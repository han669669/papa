import { useEffect, useRef, useState, type FormEvent, useCallback } from "react";
import {
  APPROVAL_REFUSALS,
  ACCENT_COLOUR_MISSING,
  COPY_EXCLUDED,
  briefCopyIsExcluded,
  copyIsExcluded,
  type UpdateBrandInput,
  AccentColourSchema,
  copyForReview,
  matchingAccentWord,
  type CopyCase,
  briefCounts,
  canManageRole,
  canChangeRole,
  canPromoteToFinal,
  inStudioFilter,
  waitsForDecision,
  OUTPUT_TARGETS,
  type ApprovalState,
  type ChangeCategory,
  type ChangeRequestStatus,
  type ProductionState,
  type Look,
  type ProviderName,
  type QaStatus,
  type RejectKind,
  type StudioFilter,
  type StudioItem,
  type TargetMarket,
  type Treatment,
  aiAppName,
  DRAFTS_PER_IDEA,
} from "@papa/domain";
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  Link2,
  Plus,
  RefreshCw,
  Trash2,
  WifiOff,
} from "lucide-react";
import { activityItem, activityActor, localActivityItem, memberName, type AuditItem } from "@/lib/activity";
import { ClientReview } from "@/components/ClientReview";
import { Dropdown } from "@/components/Dropdown";
import { BrandAdRules } from "@/components/BrandAdRules";
import { ResetSignInApp } from "@/components/ResetSignInApp";
import { MemberBrands } from "@/components/MemberBrands";
import { TransferOwnership } from "@/components/TransferOwnership";
import { CopyReview, IdeaCopy, type IdeaWords } from "@/components/IdeaCopy";
import { Badge } from "@/components/ui/badge";
import { Banner, BannerDescription, BannerTitle } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SyntheticAdPreview } from "@/components/SyntheticAdPreview";
import { ClosedWorkspace, ClosedWorkspaceRow, type ClosedOrg } from "@/components/ClosedWorkspace";
import { DeleteAsk, RecentlyDeleted } from "@/components/DeletedItems";
import { PlanAndBilling, returningUpgrade } from "@/components/PlanAndBilling";
import { BRAND_HOLD_NOTES, BRAND_LIMIT_NOTE, BRIEF_LIMIT_NOTE, DISPUTE_NOTE, READ_ONLY_NOTE } from "@/lib/plan-summary";
import { StartPlan } from "@/components/StartPlan";
import { firstSteps } from "./lib/first-steps.js";
import { ConnectApp } from "@/components/ConnectApp";
import { clearMfaSetupAsked, MfaSetup, mfaSetupAsked } from "@/components/MfaSetup";
import { AccountSettings, returningToAccount } from "@/components/AccountSettings";
import { ChangeKindPicker, changeKindLabel, changePoints } from "@/components/ChangeKinds";
import { RejectKindPicker, rejectKindLabel } from "@/components/RejectKinds";
import { Logo } from "@/components/Logo";
import { DemoWorkspace } from "@/demo/DemoWorkspace";
import {
  clearStoredAccessToken,
  rememberUpgrade,
  completeCognitoPkceCallback,
  getStoredAccessToken,
  ApiRequestError,
  hasInviteToken,
  type Campaign,
  type ChangeRequest,
  type DeletedItem,
  type MemberRole,
  type BrandSelection,
  type RefinedCreative,
  PapaApiClient,
  readInviteToken,
  forgetInviteToken,
  hasKeySetupToken,
  readKeySetupToken,
  forgetKeySetupToken,
  forgetConnectRequest,
  readConnectRequest,
  rememberOrgId,
  openingOrgId,
  reloadWorkspace,
  workspaceChoices,
  readLiveAuthConfig,
  SITE_URL,
  startCognitoPkceLogin,
  RECOVERY_CODES_REQUIRED_EVENT,
  BRAND_HOLD_EVENT,
  signInMark,
  endCognitoSession,
} from "./lib/api-client.js";

type TabId = "studio" | "brands" | "shares" | "settings";

interface ShareItem {
  id: string;
  label: string;
  status: "active" | "revoked";
  viewOnly: boolean;
  reviewPath: string;
  /** Signed in: true when Papa. keeps the link, so Copy can ask for it again. */
  copyable?: boolean;
}

interface ExportItem {
  id: string;
  scope: "org_snapshot" | "batch_pack";
  status: "completed";
  createdAt: string;
  downloadUrl?: string | null;
}

interface CreativeItem {
  id: string;
  batchId?: string;
  brandId?: string;
  productName?: string;
  directionIndex?: number;
  title: string;
  treatment: Treatment;
  stage: "draft" | "final";
  width: number;
  height: number;
  productionState: ProductionState;
  qaStatus: QaStatus;
  approvalState: ApprovalState;
  /** What the reviewer asked to change. */
  approvalNote?: string | null;
  /** The reasons a person gave when they rejected this draft. */
  rejectKinds?: string[];
  /** Why the last image failed, in plain words. Only on a failed ad. */
  failureReason?: string | null;
  /** When the ad was made: a draft made since the last visit has a "New" mark. */
  createdAt?: string;
  /** How many refinement rounds the ad has had, and whether the image before the round is kept. */
  refinementRound?: number;
  hasPrevious?: boolean;
  /** False when the workspace says the draft has no image yet, for example a spare an AI did not render. */
  hasImage?: boolean;
  /** The key of the draft's current image, when the workspace gives it. A new image has a new key. */
  mediaKey?: string | null;
  /** The second draft of an idea: made only when the first one has a fault, or when someone asks for more. */
  spare?: boolean;
  /** The ad's own revised scene and words. A field that is null uses the idea, then the brief. */
  refined?: { scene: string | null; headline: string | null; subline: string | null };
  /** The scene and words of the draft's idea, when its brief has ideas. */
  idea?: {
    scene: string | null; headline: string | null; subline: string | null;
    headlineCase?: CopyCase; sublineCase?: CopyCase; accentWord?: string; accentColour?: string | null;
  };
  apcaLc?: number;
  /** On a final: the draft it was made from, and that draft's refinement round at that moment. */
  sourceDraftId?: string | null;
  sourceRound?: number | null;
  subtitle?: string;
  variantLabel?: string;
  palette?: [string, string, string];
}

interface BrandItem {
  id: string;
  name: string;
  slug: string;
  /** A Google Fonts family for the words on the ads. None: the house font. */
  fontFamily?: string | null;
  accentColour?: string | null;
  noLogo?: boolean;
  excludedPhrases?: string[];
}

interface ProductItem {
  id: string;
  brandId: string;
  name: string;
  productUrl?: string;
  /** The words on the front label, one line each, quoted to the image model. */
  labelText?: string;
}

interface FactItem {
  id: string;
  brandId: string;
  claim: string;
  sourceUrl?: string;
  verified: boolean;
}

interface ByokItem {
  provider: ProviderName;
  keyHint: string;
  updatedAt: string;
}

interface GrantItem {
  id: string;
  clientIdUrl: string;
  scopeMode: "owner_equivalent" | "read_only";
  status: "active" | "revoked";
}

const ROLE_LABELS: Record<MemberRole, string> = { owner: "Owner", admin: "Admin", member: "Member", client_reviewer: "Client reviewer" };


/** Says why a change to people or invites was refused, from the API's error code. */
function memberNote(err: unknown, fallback: string): string {
  const code = err instanceof ApiRequestError ? err.code : undefined;
  if (code === "last_owner") return "A workspace needs one Owner. In People, choose Transfer ownership first.";
  if (code === "email_mismatch") return "This invite is for another email address. Sign out, then sign in with that address.";
  if (code === "email_unverified") return "Confirm your email address, then sign in again.";
  if (code === "already_member") return "You are in this workspace already.";
  if (code === "not_found") return "This invite has ended or was used. Ask for a new one.";
  if (code === "rate_limited") return "This workspace reached 20 invites in 24 hours. Try again later.";
  if (code === "forbidden") return "Your role cannot do this.";
  if (code === "email_code_required") return "Type the code from your email to change people.";
  if (code === "recovery_codes_required") return "Make new recovery codes first, then try again.";
  return fallback;
}

/** Says what stops an image from being made, from the API's error code. */
/** "Idea 2, draft 1" for a draft of a brief with ideas, "Draft 3" for one without, nothing for a final. */
function draftLabel(c: Pick<RefinedCreative, "draftNumber" | "ideaIndex">): string | undefined {
  if (!c.draftNumber) return undefined;
  if (c.ideaIndex === null || c.ideaIndex === undefined) return `Draft ${c.draftNumber}`;
  return `Idea ${c.ideaIndex + 1}, draft ${((c.draftNumber - 1) % DRAFTS_PER_IDEA) + 1}`;
}

/** The last draft of an idea is its spare: an AI renders it only when the first draft has a fault. */
function isSpareDraft(c: Pick<RefinedCreative, "draftNumber" | "ideaIndex">): boolean {
  if (!c.draftNumber || c.ideaIndex === null || c.ideaIndex === undefined) return false;
  return (c.draftNumber - 1) % DRAFTS_PER_IDEA === DRAFTS_PER_IDEA - 1;
}

/** What one draft costs on fal.ai, in US dollars: Nano Banana 3 at 2K (fal.ai answered US$0.066 to 0.071 on test images, 12-12-2026). A final costs nothing more. */
const DRAFT_COST_USD = 0.07;
const DRAFT_COUNT = { focused: 2, standard: 6, expanded: 10 } as const;

/** The refinement fields of an ad as the workspace holds them. */
function refinedOf(c: RefinedCreative) {
  return {
    sourceDraftId: c.sourceDraftId,
    sourceRound: c.sourceRound,
    refinementRound: c.refinementRound,
    hasPrevious: Boolean(c.previousMediaKey),
    ...(c.mediaKey !== undefined ? { hasImage: Boolean(c.mediaKey), mediaKey: c.mediaKey } : {}),
    spare: isSpareDraft(c),
    refined: { scene: c.refinedScene, headline: c.refinedHeadline, subline: c.refinedSubline },
    idea: {
      scene: c.ideaScene ?? null, headline: c.ideaHeadline ?? null, subline: c.ideaSubline ?? null,
      headlineCase: c.ideaHeadlineCase, sublineCase: c.ideaSublineCase,
      accentWord: c.ideaAccentWord ?? undefined, accentColour: c.ideaAccentColour,
    },
    variantLabel: draftLabel(c),
  };
}

type Brief = { prompt: string; headline: string | null; subline: string | null };

function creativeCopy(
  c: RefinedCreative & Pick<CreativeItem, "stage" | "treatment"> & { batchId: string },
  batch?: Brief & { title: string },
  drafts?: Map<string, RefinedCreative>,
) {
  // A later round on the draft must never label an earlier final with the new words.
  const source = c.stage === "draft" ? c : c.sourceDraftId && drafts?.get(c.sourceDraftId);
  if (c.treatment !== "headline" || !source || (c.stage === "final" && source.refinementRound !== c.sourceRound)) {
    return { title: batch?.title ?? c.batchId };
  }
  const words = copyForReview({
    headline: source.refinedHeadline ?? source.ideaHeadline ?? batch?.headline,
    subline: source.refinedSubline ?? source.ideaSubline ?? batch?.subline,
  }, source.ideaHeadlineCase, source.ideaSublineCase);
  return { title: words.headline || batch?.title || c.batchId, subtitle: words.subline };
}

const briefsOf = (batches: Array<{ id: string } & Brief>): Record<string, Brief> =>
  Object.fromEntries(batches.map((b) => [b.id, { prompt: b.prompt, headline: b.headline, subline: b.subline }]));

function isMakingImage(state: ProductionState) {
  return state === "queued" || state === "generating" || state === "pixel_processing" || state === "qa";
}

function renderBlockerNote(err: unknown): string {
  const code = err instanceof ApiRequestError ? err.code : undefined;
  if (code === "refinement_used") return "This draft has had its round. Make its final first; then it can be changed once more.";
  if (code === "render_in_progress") return "This image is being made. Wait until it is ready.";
  if (code === "brief_limit") return BRIEF_LIMIT_NOTE;
  if (code === "final_made") return "This image has a final. To change it, change the draft; that makes a new image.";
  if (code === "earlier_final") return "The draft of this final has changed. Make a new final from the draft.";
  if (code === "copy_excluded") return COPY_EXCLUDED;
  if (code === "copy_not_placeable") return "The headline has a character or a word that cannot be placed. Change it.";
  if (code === "product_photo_missing") return "Add and verify a product photo in Brands, then tap Make image.";
  if (code === "byok_key_missing") return "Add a fal.ai key in Settings, then tap Make image.";
  return "The image could not be started. Try again.";
}

/** Customer-facing names. The stored values stay `wild` and `headline`. */
const TREATMENT_LABEL: Record<"wild" | "headline", string> = { wild: "Image only", headline: "Image with headline" };
const MARKET_OPTIONS: Array<[TargetMarket, string]> = [
  ["SG", "Singapore"],
  ["AU", "Australia"],
  ["GB", "United Kingdom"],
  ["US", "United States"],
  ["other", "Another market"],
];
const NEW_CAMPAIGN = "new";
const marketLabel = (market: TargetMarket) => MARKET_OPTIONS.find(([value]) => value === market)?.[1] ?? market;

const LOOK_OPTIONS: Array<[Look, string]> = [
  ["warm_studio", "Warm studio"],
  ["colour_block", "Colour block"],
  ["real_surface", "Real surface"],
  ["phone_photo", "Phone photo"],
  ["top_down", "Top down"],
];

function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function maskKey(raw: string): string {
  const trimmed = raw.trim();
  return `••••${trimmed.length >= 4 ? trimmed.slice(-4) : "****"}`;
}

const ACTIVITY_LABELS: Record<string, string> = {
  "batch.create": "Brief made",
  "campaign.create": "Campaign made",
  "campaign.update": "Campaign changed",
  "creative.qa_pass": "Check passed",
  "creative.qa_fail": "Check failed",
  "creative.qa": "Check run",
  "creative.render_queued": "Image started",
  "creative.approved": "Approved",
  "creative.changes_requested": "Changes asked",
  "creative.approval": "Decision saved",
  "creative.rejected": "Draft rejected",
  "creative.reject_reasons": "Reasons saved",
  "creative.refine": "Refinement round started",
  "change_request.create": "Change points saved",
  "change_request.resolve": "Change point marked",
  "creative.promote_final": "Draft chosen as final",
  "visual_reference.create": "Photo added",
  "invite.create": "Person invited",
  "invite.revoke": "Invite switched off",
  "invite.accept": "Person joined",
  "member.brands": "Brand access changed",
  "member.role": "Role changed",
  "member.ownership_transferred": "Ownership transferred",
  "mfa.recovery_codes_made": "Recovery codes made",
  "mfa.recovery_code_used": "Recovery code used",
  "mfa.app_off_by_link": "Authenticator app switched off by email link",
  "mfa.owner_reset": "Sign-in app reset by Owner",
  "security.device_remembered": "Device remembered after an email code",
  "security.devices_forgotten": "Remembered devices forgotten",
  "member.remove": "Person removed",
  "share.create": "Review link made",
  "share.revoke": "Review link switched off",
  "export.create": "Export made",
  "export.download": "Export downloaded",
  "auth.sign_in": "Signed in",
  "org.close": "Workspace deleted",
  "org.restore": "Workspace restored",
  "brand.delete": "Brand deleted",
  "brand.restore": "Brand restored",
  "product.delete": "Product deleted",
  "product.restore": "Product restored",
  "creative.delete": "Ad deleted",
  "creative.restore": "Ad restored",
  "brand.create": "Brand added",
  "brand.update": "Brand changed",
  "product.update": "Product changed",
  "visual_reference.verify": "Photo checked",
  "visual_reference.delete": "Photo deleted",
  "search.reconcile": "Search index requested",
  "research.request": "Research requested",
  "product.create": "Product added",
  "brand_fact.add": "Fact added",
  "byok.store": "Key saved",
  "byok.delete": "Key removed",
  "agent_grant.create": "AI connected",
  "agent_grant.revoke": "AI disconnected",
  "billing.house_plan_set": "Free plan given by Papa.",
  "billing.house_plan_removed": "Free plan taken away by Papa.",
};

function activityLabel({ action, outcome }: AuditItem): string {
  if (outcome === "failed" && action === "export.create") return "Export failed";
  if (outcome === "failed" && action === "export.download") return "Download link failed";
  const label = ACTIVITY_LABELS[action] ?? action.replace(/[._]/g, " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

const DEMO_CREATIVES: CreativeItem[] = [
  {
    id: "c-1",
    brandId: "b-1",
    title: "Cold Brew Concentrate: 18h Steep",
    subtitle: "Single-origin Arabica, zero sugar, poured over hand-cut ice.",
    treatment: "headline",
    stage: "draft",
    width: OUTPUT_TARGETS.draft.width,
    height: OUTPUT_TARGETS.draft.height,
    productionState: "review_ready",
    qaStatus: "pass",
    approvalState: "pending",
    apcaLc: 78.4,
    palette: ["#1C1A17", "#3A2D21", "#F5F3EE"],
  },
  {
    id: "c-2",
    brandId: "b-1",
    title: "Ceremonial Matcha: Morning Ritual",
    subtitle: "First-harvest Uji tencha.",
    treatment: "wild",
    stage: "draft",
    width: OUTPUT_TARGETS.draft.width,
    height: OUTPUT_TARGETS.draft.height,
    productionState: "review_ready",
    qaStatus: "pass",
    approvalState: "approved",
    apcaLc: 82.1,
    palette: ["#18241C", "#2E4735", "#F5F3EE"],
  },
  {
    id: "c-3",
    brandId: "b-1",
    title: "Oat Latte Pack: Subscription Launch",
    subtitle: "Six cartons. Ready to pour.",
    treatment: "headline",
    stage: "final",
    width: OUTPUT_TARGETS.final.width,
    height: OUTPUT_TARGETS.final.height,
    productionState: "completed",
    qaStatus: "pass",
    approvalState: "approved",
    apcaLc: 86.2,
    palette: ["#161922", "#263661", "#F5F3EE"],
  },
];

/** The page opens signed in, or on the way back from the sign-in page: it must not show the sample workspace first. */
const DEMO_BRANDS: BrandItem[] = [{ id: "b-1", name: "Kopi Lab", slug: "kopi-lab" }];
const DEMO_AUDITS: AuditItem[] = [{ id: "a-1", action: "Workspace ready", target: "Demo", at: "Just now" }];

const STARTS_SIGNED_IN = Boolean(readLiveAuthConfig() && (getStoredAccessToken() || window.location.pathname.startsWith("/auth/callback")));

export function App() {
  // True until the first read of the person's workspace ends, well or not.
  const [firstLoad, setFirstLoad] = useState(STARTS_SIGNED_IN);
  const [accountAction, setAccountAction] = useState(returningToAccount);
  const [accountEmail, setAccountEmail] = useState<string>();
  const [tab, setTab] = useState<TabId>(accountAction ? "settings" : "studio");
  // The Studio opens on what waits for a person (Reject plan, PR C).
  const [studioFilter, setStudioFilter] = useState<StudioFilter>("ready");
  // Briefs whose drafts are all decided fold into one "Done" row; a tap opens one.
  const [openDoneBriefs, setOpenDoneBriefs] = useState<string[]>([]);
  // When this browser last opened the Studio of this workspace: a draft made after it has a "New" mark.
  const [seenBefore, setSeenBefore] = useState<number | null>(null);
  const [creatives, setCreatives] = useState<CreativeItem[]>(STARTS_SIGNED_IN ? [] : DEMO_CREATIVES);
  const [batchTitle, setBatchTitle] = useState("");
  const [batchTreatment, setBatchTreatment] = useState<Treatment>("wild");
  const [batchProductId, setBatchProductId] = useState("p-1");
  const [batches, setBatches] = useState<Array<{ id: string; title: string }>>([]);
  const [selectedBatchId, setSelectedBatchId] = useState("");
  const [lightboxCreativeId, setLightboxCreativeId] = useState<string | null>(null);
  const [mediaUrls, setMediaUrls] = useState<Record<string, string>>({});
  // The image version on screen for each ad. An approval names it, so an unseen new image cannot be approved.
  const shownMediaKeysRef = useRef<Record<string, string>>({});
  const pendingMediaKeysRef = useRef<Record<string, { url: string; mediaKey: string }>>({});
  // When each image link was handed out. A link lasts 60 seconds; one that fails after that is asked for again.
  const mediaIssuedAtRef = useRef<Record<string, number>>({});
  // Each image is kept in the page as a local copy (a blob: link), so "Open image in new tab" works for as long as
  // the page is open (owner, 11-12-2026); a link from the server lasts 60 seconds. Keyed by "current:" or "previous:".
  const localImagesRef = useRef<Record<string, string>>({});
  // Images that are getting a new link now. The contact sheet and the open ad can report one failure twice.
  const mediaRefreshingRef = useRef<Set<string>>(new Set());
  const [showNewDraft, setShowNewDraft] = useState(false);
  const [batchPreset, setBatchPreset] = useState<"focused" | "standard" | "expanded">("standard");
  const [batchLook, setBatchLook] = useState<Look>("warm_studio");
  const [batchScene, setBatchScene] = useState("");
  const [ideaWords, setIdeaWords] = useState<IdeaWords[]>([]);
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  // The points asked on the ads opened in this visit, and the "ask for changes" form of the open ad.
  const [changeRequests, setChangeRequests] = useState<ChangeRequest[]>([]);
  const [askingFor, setAskingFor] = useState<string | null>(null);
  // A draft just rejected: its optional reasons, and Undo for 8 seconds (then "Move back to review").
  const [justRejected, setJustRejected] = useState<{ id: string; kinds: RejectKind[]; undo: boolean } | null>(null);
  const [confirmRejectFor, setConfirmRejectFor] = useState<string | null>(null);
  const [askKinds, setAskKinds] = useState<ChangeCategory[]>([]);
  const [askNote, setAskNote] = useState("");
  const [askBusy, setAskBusy] = useState(false);
  // The scene and words of each brief, and the refinement form of the open ad.
  const [briefs, setBriefs] = useState<Record<string, Brief>>({});
  const [refiningFor, setRefiningFor] = useState<string | null>(null);
  // Keep a refusal beside the action in long, scrollable forms.
  const [copyBlocked, setCopyBlocked] = useState(false);
  const copyWarningRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    setCopyBlocked(false);
  }, [showNewDraft, batchTreatment, refiningFor, lightboxCreativeId]);
  useEffect(() => {
    // Leave room below the message for the submit button it pushed down.
    if (copyBlocked) copyWarningRef.current?.scrollIntoView({ block: "center" });
  }, [copyBlocked]);
  const copyWarning = copyBlocked && (
    <p ref={copyWarningRef} role="alert" className="text-sm text-destructive">{COPY_EXCLUDED}</p>
  );
  const [refineScene, setRefineScene] = useState("");
  const [refineHeadline, setRefineHeadline] = useState("");
  const [refineSubline, setRefineSubline] = useState("");
  // The scene and words when the form opened. A field that still equals its start is not sent.
  const [refineStart, setRefineStart] = useState({ scene: "", headline: "", subline: "" });
  const [refinePoints, setRefinePoints] = useState<string[]>([]);
  const [refineBusy, setRefineBusy] = useState(false);
  const refineInFlight = useRef(false);
  // The image before the round, shown in place of the new one while "Before" is picked.
  const [showPrevious, setShowPrevious] = useState(false);
  const [previousUrls, setPreviousUrls] = useState<Record<string, string>>({});
  const askInFlight = useRef(false);
  const justRejectedId = justRejected?.undo ? justRejected.id : null;
  // The reasons row belongs to the ad on screen: closing it or opening another ad ends it.
  useEffect(() => {
    setJustRejected((prev) => (prev && prev.id !== lightboxCreativeId ? null : prev));
  }, [lightboxCreativeId]);
  useEffect(() => {
    if (!justRejectedId) return;
    const timer = window.setTimeout(() => {
      setJustRejected((prev) => (prev && prev.id === justRejectedId ? { ...prev, undo: false } : prev));
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [justRejectedId]);
  const briefInFlight = useRef(false);
  const campaignAttempt = useRef<{ key: string; id: string } | null>(null);
  // "" is no campaign, NEW_CAMPAIGN makes one with the brief, any other value is a campaign id.
  const [batchCampaign, setBatchCampaign] = useState("");
  const [campaignName, setCampaignName] = useState("");
  const [campaignMarket, setCampaignMarket] = useState<TargetMarket>("SG");
  const [isOffline, setIsOffline] = useState<boolean>(
    typeof navigator !== "undefined" ? !navigator.onLine : false,
  );
  const [brokenMedia, setBrokenMedia] = useState<Record<string, boolean>>({});
  const [brandSubTab, setBrandSubTab] = useState<"truth" | "visuals" | "search">("truth");

  useEffect(() => {
    const onOnline = () => setIsOffline(false);
    const onOffline = () => setIsOffline(true);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [allBrands, setAllBrands] = useState<boolean | null>(null);
  const [brands, setBrands] = useState<BrandItem[]>(STARTS_SIGNED_IN ? [] : DEMO_BRANDS);
  const [activeBrandId, setActiveBrandId] = useState<string>(STARTS_SIGNED_IN ? "" : "b-1");
  const [products, setProducts] = useState<ProductItem[]>([
    {
      id: "p-1",
      brandId: "b-1",
      name: "Cold Brew Concentrate",
      productUrl: "https://example.com/cold-brew",
    },
    {
      id: "p-2",
      brandId: "b-1",
      name: "Ceremonial Matcha Tin",
      productUrl: "https://example.com/matcha",
    },
  ]);
  const [facts, setFacts] = useState<FactItem[]>([
    {
      id: "f-1",
      brandId: "b-1",
      claim: "Steeped 18 hours in small batches with single-origin Arabica.",
      sourceUrl: "https://example.com/cold-brew",
      verified: true,
    },
    {
      id: "f-2",
      brandId: "b-1",
      claim: "First-harvest Uji tencha stone-milled in small lots.",
      sourceUrl: "https://example.com/matcha",
      verified: true,
    },
  ]);
  const [byok, setByok] = useState<ByokItem[]>([]);
  // What the first load could read: `ads` is the brands and the ads. A read that failed says nothing, so the first steps do not take it for "none".
  const [loaded, setLoaded] = useState({ ads: false, keys: false });
  const [grants, setGrants] = useState<GrantItem[]>([
    {
      id: "g-1",
      clientIdUrl: "https://claude.ai/oauth/mcp-oauth-client-metadata",
      scopeMode: "owner_equivalent",
      status: "active",
    },
  ]);
  const [audits, setAudits] = useState<AuditItem[]>(STARTS_SIGNED_IN ? [] : DEMO_AUDITS);
  const [shares, setShares] = useState<ShareItem[]>([]);
  const [shareLabel, setShareLabel] = useState("");
  const [shareViewOnly, setShareViewOnly] = useState(false);
  const [exportsList, setExportsList] = useState<ExportItem[]>([]);
  const [liveConfig] = useState(() => readLiveAuthConfig());
  const [accessToken, setAccessToken] = useState<string | null>(() => getStoredAccessToken());
  const [activeOrgId, setActiveOrgId] = useState<string | null>(null);
  useEffect(() => {
    if (!activeOrgId) return;
    const key = `papa.studio.seen.${activeOrgId}`;
    let before: number | null = null;
    try {
      const kept = Number(window.localStorage.getItem(key));
      before = Number.isFinite(kept) && kept > 0 ? kept : null;
      window.localStorage.setItem(key, String(Date.now()));
    } catch {
      before = null;
    }
    setSeenBefore(before);
  }, [activeOrgId]);
  const [activeOrgSlug, setActiveOrgSlug] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<Array<{ id: string; name: string }>>([]);
  const [closedOrgs, setClosedOrgs] = useState<ClosedOrg[]>([]);
  /** Set for a workspace that never had a plan: it shows one screen, "Start your 30 days free". */
  const [noPlan, setNoPlan] = useState<{ isOwner: boolean; trial: boolean } | null>(null);
  const [deleteAsked, setDeleteAsked] = useState(false);
  const [deleteNote, setDeleteNote] = useState<string | null>(null);
  const [deletedItems, setDeletedItems] = useState<DeletedItem[] | "failed" | null>(null);
  const [deletedItemsTry, setDeletedItemsTry] = useState(0);
  const [deletedItemsTruncated, setDeletedItemsTruncated] = useState(false);
  const [authStatusNote, setAuthStatusNote] = useState<string | null>(() =>
    liveConfig && !getStoredAccessToken() && hasInviteToken()
      ? "You have an invite. Sign in or sign up with the invited email address to join."
      : liveConfig && !getStoredAccessToken() && hasKeySetupToken()
        ? "You opened a key setup link. Sign in as an Owner or Admin to add your key."
        : null,
  );
  const [members, setMembers] = useState<Array<Partial<BrandSelection> & { userSub: string; email: string; role: MemberRole; isYou: boolean }>>(() =>
    // The demo has no server, so it shows one person: you, as the Owner.
    liveConfig ? [] : [{ userSub: "demo-owner", email: "demo@users.invalid", role: "owner", isYou: true }],
  );
  const [invites, setInvites] = useState<Array<{ id: string; email: string; role: MemberRole; link?: string; emailSent?: boolean }>>([]);
  // Signed in, the role is the least one until the server names it.
  const [yourRole, setYourRole] = useState<MemberRole>(liveConfig ? "member" : "owner");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<MemberRole>("member");
  const authSessionRef = useRef(0);
  const signInCallback = useRef<Promise<string | null> | null>(null);
  // The person asked to turn the authenticator app on, in Settings. Nothing else asks for it. A set-up that left
  // for the sign-in service comes back to it.
  const [needsMfa, setNeedsMfa] = useState(mfaSetupAsked);
  // Null until the server has said. "unknown": the server could not say.
  const [mfaOn, setMfaOn] = useState<boolean | "unknown" | null>(null);
  // The authenticator app is on but the person has no recovery code left: they get new ones before the workspace.
  const [needsCodes, setNeedsCodes] = useState(false);
  const [codesLeft, setCodesLeft] = useState<number | null>(null);
  const makeRecoveryCodes = useCallback(
    async (inboxCode?: string) => {
      if (!liveConfig || !accessToken) throw new Error("not signed in");
      return (await new PapaApiClient(liveConfig.apiUrl, accessToken).makeRecoveryCodes(inboxCode)).codes;
    },
    [liveConfig, accessToken],
  );
  const sendInboxCode = useCallback(async () => {
    if (!liveConfig || !accessToken) throw new Error("not signed in");
    await new PapaApiClient(liveConfig.apiUrl, accessToken).sendInboxCode();
  }, [liveConfig, accessToken]);
  useEffect(() => {
    // The API refuses the workspace itself, so this screen is not the only guard.
    const onNoCodes = () => setNeedsCodes(true);
    window.addEventListener(RECOVERY_CODES_REQUIRED_EVENT, onNoCodes);
    return () => {
      window.removeEventListener(RECOVERY_CODES_REQUIRED_EVENT, onNoCodes);
    };
  }, []);
  // The grid shows each image the workspace has, also one an AI made outside the app. One link per image is
  // asked for here: a new image (a new key) is asked for again, and so is one whose link could not be had.
  // A link that ran out is asked for again when its image fails (handleMediaError).
  const gridMediaAskedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!liveConfig || !accessToken || !activeOrgId) {
      gridMediaAskedRef.current.clear();
      return;
    }
    for (const c of creatives) {
      const asked = `${c.id}:${c.mediaKey ?? ""}`;
      if (c.hasImage && !gridMediaAskedRef.current.has(asked)) {
        gridMediaAskedRef.current.add(asked);
        void loadMedia(c.id).then((ok) => {
          if (!ok) gridMediaAskedRef.current.delete(asked);
        });
      }
    }
  }, [creatives, liveConfig, accessToken, activeOrgId]);
  const holdTokenRef = useRef<string | null>(null);
  holdTokenRef.current = accessToken;
  useEffect(() => {
    // A change refused because of the brands of the plan says why. It waits a moment, so it is the last word
    // after the note of the act that was refused.
    let timer: number | undefined;
    const onHold = (event: Event) => {
      const { error, signIn } = ((event as CustomEvent).detail ?? {}) as { error?: string; signIn?: string };
      const note = BRAND_HOLD_NOTES[String(error)];
      // A request that outlived its sign-in says nothing to the next person.
      // Null after a sign-out: then nothing is compared and nothing is kept.
      const mine = () => holdTokenRef.current !== null && signInMark(holdTokenRef.current) === signIn;
      if (!note || !mine()) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (mine()) setAuthStatusNote(note);
      }, 0);
    };
    window.addEventListener(BRAND_HOLD_EVENT, onHold);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener(BRAND_HOLD_EVENT, onHold);
    };
  }, []);
  const queuingRenderIdsRef = useRef<Set<string>>(new Set());

  const [brandName, setBrandName] = useState("");
  const [productName, setProductName] = useState("");
  const [productBrandId, setProductBrandId] = useState("b-1");
  const [factBrandId, setFactBrandId] = useState("b-1");
  const [factClaim, setFactClaim] = useState("");
  const [factUrl, setFactUrl] = useState("");
  const [visualRefs, setVisualRefs] = useState<
    Array<{
      id: string;
      brandId: string;
      productId?: string | null;
      kind: "product_lock" | "packaging" | "logo" | "lifestyle" | "other";
      label: string;
      status: "pending_upload" | "verified" | "rejected";
      dimensions?: string;
    }>
  >([
    {
      id: "vr-1",
      brandId: "b-1",
      productId: "p-1",
      kind: "product_lock",
      label: "Cold Brew 250ml Bottle (Front Packshot)",
      status: "verified",
      dimensions: "1200 × 1500",
    },
  ]);
  const [refLabel, setRefLabel] = useState("");
  const [fontDraft, setFontDraft] = useState("");
  const [colourDraft, setColourDraft] = useState("");
  const [labelProductId, setLabelProductId] = useState("");
  const [labelDraft, setLabelDraft] = useState("");
  // One label save at a time: an earlier answer must not overwrite a newer save or newer typing.
  const [labelSaving, setLabelSaving] = useState(false);
  const [refKind, setRefKind] = useState<"product_lock" | "packaging" | "logo">("product_lock");
  const [refProductId, setRefProductId] = useState("");
  const [refFile, setRefFile] = useState<File | null>(null);
  const refFileInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (tab !== "brands" || brandSubTab !== "visuals") {
      setRefFile(null);
      if (refFileInputRef.current) refFileInputRef.current.value = "";
    }
  }, [tab, brandSubTab]);

  useEffect(() => {
    const firstProduct = products.find((p) => p.brandId === activeBrandId);
    setBatchProductId(firstProduct?.id ?? "");
  }, [activeBrandId, products]);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<
    Array<{ entityType: string; entityId: string; title: string; snippet: string }>
  >([]);
  const [parallelKeyInput, setParallelKeyInput] = useState("");
  const [falKeyInput, setFalKeyInput] = useState("");
  const [savingKeyProvider, setSavingKeyProvider] = useState<ProviderName | null>(null);
  const falKeyInputRef = useRef<HTMLInputElement | null>(null);
  const parallelKeyInputRef = useRef<HTMLInputElement | null>(null);
  const focusedKeySetupTokenRef = useRef<string | null>(null);
  const [pendingKeySetup, setPendingKeySetup] = useState<{
    token: string;
    orgId: string;
    provider: ProviderName;
    expiresAt: string;
  } | null>(null);
  const [connectRequest, setConnectRequest] = useState<string | null>(() => (liveConfig ? readConnectRequest() : null));

  useEffect(() => {
    if (!liveConfig) return;
    let cancelled = false;
    const sessionId = ++authSessionRef.current;
    const isStale = () => cancelled || authSessionRef.current !== sessionId || !getStoredAccessToken();
    // The page opened as signed in and held the sample back; with no sign-in after all, the visitor gets it.
    const showDemo = () => {
      if (!STARTS_SIGNED_IN) return;
      setBrands(DEMO_BRANDS);
      setActiveBrandId(DEMO_BRANDS[0].id);
      setCreatives(DEMO_CREATIVES);
      setAudits(DEMO_AUDITS);
    };
    void (async () => {
      try {
        // Strict Mode can restart this effect after the one-use callback has cleared
        // the URL but before the new Account permissions arrive. Share that exchange.
        signInCallback.current ??= completeCognitoPkceCallback(liveConfig);
        const token = await signInCallback.current;
        if (cancelled || authSessionRef.current !== sessionId) return;
        setAccessToken(token);
        if (!token) {
          // The sign-in page sent the person back with no sign-in: they are a visitor again.
          if (!cancelled) showDemo();
          return;
        }
        const api = new PapaApiClient(liveConfig.apiUrl, token);
        let joinedOrgId: string | undefined;
        const inviteToken = readInviteToken();
        if (inviteToken) {
          try {
            joinedOrgId = (await api.acceptInvite(inviteToken)).orgId;
            forgetInviteToken();
          } catch (err) {
            // The server gave its answer, so the link is spent. An expired sign-in, a lost connection or the wrong
            // account keeps it: the person signs out, signs in with the invited address, and the link is tried again.
            // An unconfirmed address keeps it too, for the sign-in after the person confirms.
            const keep = err instanceof ApiRequestError && (err.code === "email_mismatch" || err.code === "email_unverified");
            const retry = err instanceof ApiRequestError && (err.status === 401 || err.status >= 500 || keep);
            if (err instanceof ApiRequestError && !retry) forgetInviteToken();
            if (!isStale()) setAuthStatusNote(memberNote(err, "The invite could not be used. Open the link again."));
          }
          if (isStale()) return;
        }
        let keySetupOrgId: string | undefined;
        const keySetupToken = readKeySetupToken();
        if (keySetupToken) {
          try {
            const resolved = await api.resolveKeySetupLink(keySetupToken);
            if (!isStale()) {
              keySetupOrgId = resolved.orgId;
              setPendingKeySetup({
                token: keySetupToken,
                orgId: resolved.orgId,
                provider: resolved.provider,
                expiresAt: resolved.expiresAt,
              });
              setTab("settings");
            }
          } catch (err) {
            if (err instanceof ApiRequestError && (err.status === 404 || err.status === 410)) {
              forgetKeySetupToken();
            }
            if (!isStale()) {
              const note =
                err instanceof ApiRequestError && err.status === 403
                  ? "Only an Owner or Admin of that workspace can use this key setup link."
                  : err instanceof ApiRequestError && err.code === "link_used"
                    ? "This key setup link has already been used."
                    : err instanceof ApiRequestError && err.code === "link_expired"
                      ? "This key setup link has expired. Ask your AI app for a fresh one or add your key in Settings."
                      : err instanceof ApiRequestError && err.status === 404
                        ? "This key setup link is not valid. Ask your AI app for a fresh one or add your key in Settings."
                        : "The key setup link could not be opened. Try again.";
              setAuthStatusNote(note);
            }
          }
          if (isStale()) return;
        }
        const { orgs, closed = [], accountEmail } = await api.listOrgs();
        if (isStale()) return;
        setAccountEmail(accountEmail);
        setClosedOrgs(closed);
        let firstOrgId = openingOrgId(orgs, keySetupOrgId ?? joinedOrgId);
        // A person whose only workspace is deleted chooses what comes next. No new workspace is made for them.
        if (!firstOrgId && closed.length > 0) {
          rememberUpgrade(null);
          return;
        }
        let created: Awaited<ReturnType<typeof api.createOrg>> | undefined;
        if (!firstOrgId) {
          created = await api.createOrg(
            "My Studio",
            `studio-${Math.random().toString(36).slice(2, 8)}`,
          );
          firstOrgId = created.org.id;
        }
        if (isStale()) return;
        setWorkspaces(workspaceChoices(created ? [created.org] : orgs));
        rememberOrgId(firstOrgId);
        const roleNow = created ? "owner" : orgs.find((o) => o.id === firstOrgId)?.role;
        const resumeUpgrade = roleNow === "owner" && returningUpgrade()?.orgId === firstOrgId;
        if (!resumeUpgrade) rememberUpgrade(null);
        if (roleNow) setYourRole(roleNow);
        if (roleNow === "client_reviewer") {
          setActiveOrgId(firstOrgId);
          return;
        }
        // The lock is the server's: this only picks the screen.
        const plan = await api.getBilling(firstOrgId).catch((err) => (err instanceof ApiRequestError && err.code === "plan_required" ? { locked: true, trial: false } : null));
        if (isStale()) return;
        if (plan?.locked) {
          rememberUpgrade(null);
          setNoPlan({ isOwner: roleNow === "owner", trial: plan.trial });
          setActiveOrgId(firstOrgId);
          return;
        }
        // Read-only is the server's too: this only says so once, before a change is refused.
        if (resumeUpgrade) setTab("settings");
        if (plan && "readOnly" in plan && plan.readOnly) setAuthStatusNote(plan.disputed ? DISPUTE_NOTE : READ_ONLY_NOTE);
        setActiveOrgId(firstOrgId);
        setActiveOrgSlug(orgs.find((o) => o.id === firstOrgId)?.slug ?? created?.org.slug ?? null);
        const [
          brandRes,
          prodRes,
          batchRes,
          creativeRes,
          shareRes,
          exportRes,
          byokRes,
          grantRes,
          auditRes,
          campaignRes,
        ] = await Promise.allSettled([
          api.listBrands(firstOrgId),
          api.listProducts(firstOrgId),
          api.listBatches(firstOrgId),
          api.listCreatives(firstOrgId),
          api.listShares(firstOrgId),
          api.listExports(firstOrgId),
          api.listByok(firstOrgId),
          api.listGrants(firstOrgId),
          api.listAuditEvents(firstOrgId),
          api.listCampaigns(firstOrgId),
        ]);
        if (isStale()) return;
        if (campaignRes.status === "fulfilled") setCampaigns(campaignRes.value.campaigns);
        // People load after the first batch, not with it. The stage runs 10 requests at a time, and one more is refused.
        const loadPeople = (triesLeft: number): void => {
          if (isStale()) return;
          void api
            .listMembers(firstOrgId)
            .then((res) => {
              if (isStale()) return;
              setMembers(res.members);
              setInvites(res.invites);
              setYourRole(res.yourRole);
              if (res.yourRole !== "owner" && res.yourRole !== "admin") return;
              // A busy stage gets two more tries.
              const readApp = (triesLeft: number): Promise<void> =>
                api
                  .countRecoveryCodes()
                  .then(({ remaining, on }) => {
                    if (isStale()) return;
                    setCodesLeft(remaining);
                    setMfaOn(on);
                    if (on && remaining === 0) setNeedsCodes(true);
                  })
                  .catch(async () => {
                    if (isStale()) return;
                    if (triesLeft === 0) return setMfaOn("unknown");
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                    return readApp(triesLeft - 1);
                  });
              void readApp(2);
            })
            .catch(() => {
              // Without the answer the role stays the least one, so a busy stage gets two more tries.
              if (triesLeft > 0 && !isStale()) window.setTimeout(() => loadPeople(triesLeft - 1), 1500);
            });
        };
        loadPeople(2);
        if (brandRes.status === "fulfilled") {
          setAllBrands(brandRes.value.allBrands !== false);
          setBrands(brandRes.value.brands);
          if (brandRes.value.brands.length > 0) {
            const firstBrand = brandRes.value.brands[0]!.id;
            setActiveBrandId(firstBrand);
            setProductBrandId(firstBrand);
            setFactBrandId(firstBrand);
            const factResults = await Promise.allSettled(
              brandRes.value.brands.map((b) => api.listFacts(firstOrgId, b.id)),
            );
            const refResults = await Promise.allSettled(
              brandRes.value.brands.map((b) => api.listVisualReferences(firstOrgId, b.id)),
            );
            if (isStale()) return;
            const loadedFacts = factResults.flatMap((r) =>
              r.status === "fulfilled"
                ? r.value.facts.map((f) => ({
                    id: f.id,
                    brandId: f.brandId,
                    claim: f.claim,
                    sourceUrl: f.sourceUrl ?? undefined,
                    verified: f.verified,
                  }))
                : [],
            );
            setFacts(loadedFacts);
            const loadedRefs = refResults.flatMap((r) =>
              r.status === "fulfilled"
                ? r.value.references.map((vr) => ({
                    id: vr.id,
                    brandId: vr.brandId,
                    productId: vr.productId,
                    kind: vr.kind,
                    label: vr.label,
                    status: vr.status,
                    dimensions: vr.width && vr.height ? `${vr.width} × ${vr.height}` : undefined,
                  }))
                : [],
            );
            setVisualRefs(loadedRefs);
          } else {
            setActiveBrandId("");
            setFacts([]);
            setVisualRefs([]);
          }
        } else {
          setAllBrands(null);
          setBrands([]);
          setActiveBrandId("");
        }
        if (prodRes.status === "fulfilled") {
          const loadedProducts = prodRes.value.products.map((p) => ({
            id: p.id,
            brandId: p.brandId,
            name: p.name,
            productUrl: p.productUrl ?? undefined,
            labelText: p.labelText ?? undefined,
          }));
          setProducts(loadedProducts);
          setBatchProductId(loadedProducts[0]?.id ?? "");
        }
        if (batchRes.status === "fulfilled") {
          const loadedBatches = batchRes.value.batches.map((b) => ({ id: b.id, title: b.title }));
          setBatches(loadedBatches);
          setSelectedBatchId(loadedBatches[0]?.id ?? "");
        }
        if (batchRes.status === "fulfilled" && creativeRes.status === "fulfilled") {
          const byBatch = new Map(batchRes.value.batches.map((b) => [b.id, b]));
          const byId = new Map(creativeRes.value.creatives.map((c) => [c.id, c]));
          setCreatives(
            creativeRes.value.creatives.map((c) => ({
              id: c.id,
              batchId: c.batchId,
              brandId: byBatch.get(c.batchId)?.brandId,
              ...creativeCopy(c, byBatch.get(c.batchId), byId),
              treatment: c.treatment,
              stage: c.stage,
              width: c.width,
              height: c.height,
              productionState: c.productionState,
              qaStatus: c.qaStatus,
              approvalState: c.approvalState,
              approvalNote: c.approvalNote,
              rejectKinds: c.rejectKinds,
              failureReason: c.failureReason,
              createdAt: c.createdAt,
              ...refinedOf(c),
            })),
          );
          setBriefs(briefsOf(batchRes.value.batches));
        }
        if (shareRes.status === "fulfilled") {
          setShares(
            shareRes.value.shares.map((s) => ({
              id: s.id,
              label: s.label,
              status: s.status,
              viewOnly: !s.canApprove,
              reviewPath:
                s.status !== "active"
                  ? "Switched off"
                  : s.copyable
                    ? "Tap copy to get the link"
                    : "Made before links could be copied again. Make a new link.",
              copyable: s.status === "active" && Boolean(s.copyable),
            })),
          );
        }
        if (exportRes.status === "fulfilled") {
          setExportsList(
            exportRes.value.exports.map((ex) => ({
              id: ex.id,
              scope: ex.scope,
              status: "completed",
              createdAt: new Date(ex.createdAt).toLocaleTimeString(),
            })),
          );
        }
        setLoaded({ ads: brandRes.status === "fulfilled" && batchRes.status === "fulfilled" && creativeRes.status === "fulfilled", keys: byokRes.status === "fulfilled" });
        if (byokRes.status === "fulfilled") {
          setByok(
            byokRes.value.providers.map((c) => ({
              provider: c.provider,
              keyHint: c.keyHint,
              updatedAt: new Date(c.updatedAt).toLocaleTimeString(),
            })),
          );
        }
        // A Member may not see connections. An empty list, not the sample one.
        setGrants(grantRes.status === "fulfilled" ? grantRes.value.grants : []);
        if (auditRes.status === "fulfilled") {
          setAudits(auditRes.value.events.map(activityItem));
        }
      } catch {
        if (!cancelled && authSessionRef.current === sessionId) {
          clearStoredAccessToken();
          // The set-up belongs to this person's attempt: the next person in this tab must not meet it.
          clearMfaSetupAsked();
          setNeedsMfa(false);
          setNeedsCodes(false);
          setCodesLeft(null);
          setMfaOn(null);
          setAccessToken(null);
          setAccountEmail(undefined);
          setActiveOrgId(null);
          setWorkspaces([]);
          setAuthStatusNote("You were signed out. Sign in again.");
          showDemo();
        }
      } finally {
        if (!cancelled && authSessionRef.current === sessionId) {
          signInCallback.current = null;
          setFirstLoad(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [liveConfig]);

  function auditTargetName(ev: AuditItem): string {
    if (!ev.targetId) return ev.target;
    const id = ev.targetId;
    if (ev.action === "mfa.owner_reset" || ev.action === "member.ownership_transferred" || ev.action === "member.brands") {
      const person = members.find((m) => m.userSub === id);
      const prefix = ev.action === "member.ownership_transferred" ? "To" : "For";
      if (person?.isYou) return `${prefix} you`;
      return person ? `${prefix} ${memberName(person.email)}` : `${prefix} member ${id.slice(0, 8)}`;
    }
    return (
      shares.find((x) => x.id === id)?.label ??
      creatives.find((x) => x.id === id)?.title ??
      brands.find((x) => x.id === id)?.name ??
      products.find((x) => x.id === id)?.name ??
      visualRefs.find((x) => x.id === id)?.label ??
      (ev.action === "research.request" ? "Parallel" : undefined) ??
      grants.find((x) => x.id === id)?.clientIdUrl ??
      `${ev.target} ${id.slice(0, 8)}`
    );
  }

  function draftTitle(id: string) {
    return creatives.find((c) => c.id === id)?.title ?? "Draft";
  }

  function pushAudit(action: string, target: string) {
    const entry = localActivityItem(action, target);
    setAudits((prev) => [entry, ...prev]);
  }

  function closeAsk() {
    setAskingFor(null);
    setAskKinds([]);
    setAskNote("");
    setRefiningFor(null);
    setShowPrevious(false);
  }

  /** Opens the refinement form with the ad's scene and words as they are now, and its open points picked. */
  async function openRefine(c: CreativeItem) {
    let brief = c.batchId ? briefs[c.batchId] : undefined;
    if (!brief && c.batchId && liveConfig && accessToken && activeOrgId) {
      const sid = authSessionRef.current;
      try {
        const res = await new PapaApiClient(liveConfig.apiUrl, accessToken).listBatches(activeOrgId);
        if (authSessionRef.current !== sid) return;
        const loaded = briefsOf(res.batches);
        setBriefs(loaded);
        brief = loaded[c.batchId];
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Couldn't load the brief. Try again.");
        return;
      }
    }
    const start = {
      scene: (c.refined?.scene ?? c.idea?.scene ?? brief?.prompt ?? "").trim(),
      headline: (c.refined?.headline ?? c.idea?.headline ?? brief?.headline ?? c.title).trim(),
      subline: (c.refined?.subline ?? c.idea?.subline ?? brief?.subline ?? c.subtitle ?? "").trim(),
    };
    setRefineStart(start);
    setRefineScene(start.scene);
    setRefineHeadline(start.headline);
    setRefineSubline(start.subline);
    setRefinePoints(changeRequests.filter((r) => r.creativeId === c.id && r.status === "open").map((r) => r.id));
    setAskingFor(null);
    setRefiningFor(c.id);
  }

  /** The fields of the form that differ from what the ad is made from now. Only these are sent. */
  function refineChanges(c: CreativeItem) {
    const scene = refineScene.trim();
    const headline = refineHeadline.trim();
    const subline = refineSubline.trim();
    const words = c.treatment === "headline";
    return {
      ...(scene !== refineStart.scene ? { scene } : {}),
      ...(words && headline !== refineStart.headline ? { headline } : {}),
      ...(words && subline !== refineStart.subline ? { subline } : {}),
    };
  }

  /** Something changed, a changed scene has 10 letters or more, and a changed headline has 2 or more. */
  function refineReady(c: CreativeItem): boolean {
    const changes = refineChanges(c);
    return (
      Object.keys(changes).length > 0 &&
      (changes.scene === undefined || changes.scene.length >= 10) &&
      (changes.headline === undefined || changes.headline.length >= 2)
    );
  }

  async function handleRefine(c: CreativeItem) {
    // One round at a time: a second tap must not ask for a second image.
    if (refineInFlight.current || !refineReady(c)) return;
    const changes = refineChanges(c);
    const phrases = brands.find((brand) => brand.id === c.brandId)?.excludedPhrases ?? [];
    if (c.treatment === "headline" && copyIsExcluded(phrases, refineHeadline, refineSubline)) {
      setCopyBlocked(true);
      return;
    }
    const live = liveConfig && accessToken && activeOrgId ? new PapaApiClient(liveConfig.apiUrl, accessToken) : null;
    const orgId = activeOrgId;
    const sid = authSessionRef.current;
    // The round is on the ad: the form closes, and the earlier image and its decision no longer count.
    const settle = (fields: Partial<CreativeItem>) => {
      // The round is saved even if the image could not be queued.
      const refined = fields.refined ?? {
        scene: changes.scene ?? c.refined?.scene ?? null,
        headline: changes.headline ?? c.refined?.headline ?? null,
        subline: changes.subline ?? c.refined?.subline ?? null,
      };
      const words = copyForReview(refined, c.idea?.headlineCase, c.idea?.sublineCase);
      const updated = {
        ...fields,
        refined,
        ...(refined.headline !== null ? { title: words.headline } : {}),
        ...(refined.subline !== null ? { subtitle: words.subline } : {}),
      };
      setCreatives((prev) =>
        prev.map((item) => (item.id === c.id ? { ...item, ...updated, approvalState: "pending", approvalNote: null } : item)),
      );
      setChangeRequests((prev) => prev.map((r) => (refinePoints.includes(r.id) ? { ...r, status: "done" } : r)));
      setRefiningFor(null);
      if (!live) return;
      // Until the new image is drawn, there is none to decide on.
      delete shownMediaKeysRef.current[c.id];
      delete pendingMediaKeysRef.current[c.id];
      keepLocal(`current:${c.id}`, "");
      setMediaUrls((prev) => {
        const next = { ...prev };
        delete next[c.id];
        return next;
      });
    };
    refineInFlight.current = true;
    setRefineBusy(true);
    try {
      if (live && orgId) {
        const res = await live.refineCreative(orgId, c.id, { ...changes, changeRequestIds: refinePoints });
        if (authSessionRef.current !== sid) return;
        settle({ ...refinedOf(res.creative), productionState: "queued" });
      } else {
        // The demo keeps no earlier image, so it offers no Before and After. Its preview shows the new words.
        settle({
          refinementRound: (c.refinementRound ?? 0) + 1,
          hasPrevious: false,
        });
      }
      setAuthStatusNote(null);
      pushAudit("creative.refine", draftTitle(c.id));
    } catch (err) {
      if (authSessionRef.current !== sid) return;
      if (err instanceof ApiRequestError && err.code === "queue_error") {
        // The round is saved, but its image did not start. "Make the image again" makes it from the revised brief.
        settle({ refinementRound: (c.refinementRound ?? 0) + 1, hasPrevious: true, productionState: "failed" });
        setAuthStatusNote("The round is saved, but the image did not start. Tap Make image.");
        return;
      }
      if (err instanceof ApiRequestError && err.code === "copy_excluded") setCopyBlocked(true);
      else setAuthStatusNote(renderBlockerNote(err));
    } finally {
      refineInFlight.current = false;
      setRefineBusy(false);
    }
  }

  /** Shows the image before the round, or the new one again. The link to the earlier image is read once. */
  async function togglePrevious(c: CreativeItem, previous: boolean) {
    if (previous && liveConfig && accessToken && activeOrgId && !previousUrls[c.id]) {
      if (!(await loadPrevious(c.id))) return;
    }
    setShowPrevious(previous);
  }

  async function loadPrevious(creativeId: string): Promise<boolean> {
    if (!liveConfig || !accessToken || !activeOrgId) return false;
    const sid = authSessionRef.current;
    try {
      const res = await new PapaApiClient(liveConfig.apiUrl, accessToken).getCreativeMedia(activeOrgId, creativeId, "previous");
      if (authSessionRef.current !== sid) return false;
      const shown = await localCopy(res.url);
      if (authSessionRef.current !== sid) {
        if (shown.startsWith("blob:")) URL.revokeObjectURL(shown);
        return false;
      }
      keepLocal(`previous:${creativeId}`, shown);
      mediaIssuedAtRef.current[shown] = Date.now();
      setPreviousUrls((prev) => ({ ...prev, [creativeId]: shown }));
      return true;
    } catch {
      if (authSessionRef.current === sid) setAuthStatusNote("Couldn't load the earlier image. Try again.");
      return false;
    }
  }

  /** A local copy of the image behind a server link, or the server link itself when the copy cannot be made. */
  async function localCopy(url: string): Promise<string> {
    try {
      const res = await fetch(url);
      if (!res.ok) return url;
      return URL.createObjectURL(await res.blob());
    } catch {
      return url;
    }
  }

  /** Keeps url as the image of slot, and frees the local copy it replaces. */
  function keepLocal(slot: string, url: string) {
    const old = localImagesRef.current[slot];
    if (old && old !== url) URL.revokeObjectURL(old);
    if (url.startsWith("blob:")) localImagesRef.current[slot] = url;
    else delete localImagesRef.current[slot];
  }

  function dropLocalImages() {
    for (const url of Object.values(localImagesRef.current)) URL.revokeObjectURL(url);
    localImagesRef.current = {};
  }

  /** True when the link that failed had run out, so a new one is worth asking for. */
  function linkRanOut(url: string): boolean {
    const issuedAt = mediaIssuedAtRef.current[url];
    return issuedAt !== undefined && Date.now() - issuedAt > 55_000;
  }

  async function handlePreviousError(creativeId: string, failedUrl: string) {
    // A link that failed while it was still good is a real fault, and stays in view as one.
    if (!linkRanOut(failedUrl) || mediaRefreshingRef.current.has(`previous:${creativeId}`)) return;
    mediaRefreshingRef.current.add(`previous:${creativeId}`);
    const loaded = await loadPrevious(creativeId);
    mediaRefreshingRef.current.delete(`previous:${creativeId}`);
    if (!loaded) setShowPrevious(false);
  }

  function handleMediaError(creativeId: string, failedUrl: string) {
    if (linkRanOut(failedUrl)) {
      if (mediaRefreshingRef.current.has(creativeId)) return;
      mediaRefreshingRef.current.add(creativeId);
      void loadMedia(creativeId).finally(() => mediaRefreshingRef.current.delete(creativeId));
      return;
    }
    setBrokenMedia((prev) => ({ ...prev, [creativeId]: true }));
  }

  function handleSignOut() {
    authSessionRef.current += 1;
    clearStoredAccessToken();
    clearMfaSetupAsked();
    setNeedsMfa(false);
    setNeedsCodes(false);
    setCodesLeft(null);
    setMfaOn(null);
    setAccessToken(null);
    setAccountEmail(undefined);
    setActiveOrgId(null);
    setActiveOrgSlug(null);
    setWorkspaces([]);
    setClosedOrgs([]);
    setAllBrands(null);
    setBrands([]);
    setActiveBrandId("");
    setProducts([]);
    setFacts([]);
    setVisualRefs([]);
    setSearchHits([]);
    setCreatives([]);
    setShares([]);
    setExportsList([]);
    setByok([]);
    setLoaded({ ads: false, keys: false });
    setGrants([]);
    setAudits([]);
    setMembers([]);
    setInvites([]);
    setYourRole("member");
    setInviteEmail("");
    setParallelKeyInput("");
    setFalKeyInput("");
    setBatchTitle("");
    setIdeaWords([]);
    setBatchProductId("");
    setBatches([]);
    setCampaigns([]);
    setChangeRequests([]);
    setBriefs({});
    setPreviousUrls({});
    closeAsk();
    campaignAttempt.current = null;
    setBatchCampaign("");
    setCampaignName("");
    setSelectedBatchId("");
    setBrandName("");
    setProductName("");
    setFactClaim("");
    setFactUrl("");
    setShareLabel("");
    setShareViewOnly(false);
    setLightboxCreativeId(null);
    setMediaUrls({});
    dropLocalImages();
    gridMediaAskedRef.current.clear();
    setAuthStatusNote(null);
    if (liveConfig) endCognitoSession(liveConfig);
  }

  async function handleCreateCreative(e: FormEvent) {
    e.preventDefault();
    const title = batchTitle.trim();
    if (title.length < 2) return;
    // One brief at a time: a second tap must not make a second campaign or a second brief.
    if (briefInFlight.current) return;
    briefInFlight.current = true;
    try {
      await createCreative(title);
    } finally {
      briefInFlight.current = false;
    }
  }

  async function createCreative(title: string) {
    const sid = authSessionRef.current;
    const count = DRAFT_COUNT[batchPreset];
    const scene = batchScene.trim();
    const prompt = scene || (batchTreatment === "headline"
      ? "The product stands alone as the hero, closed and new"
      : `One bold idea for ${title}, with the product as the hero`);
    const ideas = batchTreatment === "headline" ? Array.from({ length: count / DRAFTS_PER_IDEA }, (_, index) => {
      const words = ideaWords[index];
      return {
        scene: prompt,
        headline: words?.headline?.trim() || undefined,
        subline: words?.subline?.trim() || undefined,
        headlineCase: words?.headlineCase ?? "auto",
        sublineCase: words?.sublineCase ?? "auto",
        accentWord: words?.accentWord?.trim() || undefined,
      };
    }) : undefined;
    if (briefCopyIsExcluded(selectedBrand?.excludedPhrases ?? [], { treatment: batchTreatment, headline: title, ideas })) {
      setCopyBlocked(true);
      return;
    }
    if (ideas?.some((idea) => idea.accentWord && !selectedBrand?.accentColour)) {
      setAuthStatusNote(ACCENT_COLOUR_MISSING);
      return;
    }
    if (ideas?.some((idea) => idea.accentWord && !matchingAccentWord(idea.headline ?? title, idea.accentWord))) {
      setAuthStatusNote("Choose one word from the headline, including its punctuation.");
      return;
    }
    if (liveConfig && accessToken && activeOrgId) {
      const activeBrandProducts = products.filter((p) => p.brandId === activeBrandId);
      const targetProduct =
        activeBrandProducts.find((p) => p.id === batchProductId) ?? activeBrandProducts[0];
      if (!targetProduct) {
        setAuthStatusNote("Add a product in Brands first.");
        return;
      }
      const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
      // A campaign picked for another product is not sent: the list shows only this product's campaigns.
      let campaignId = campaigns.find(
        (c) => c.id === batchCampaign && c.productId === targetProduct.id && c.status === "active",
      )?.id;
      // Checked before the campaign is saved, so a refused brief leaves nothing behind.
      if (scene && scene.length < 10) {
        setAuthStatusNote("Say a little more about the scene: 10 characters or more. Or leave it empty.");
        return;
      }
      if (batchCampaign === NEW_CAMPAIGN) {
        const name = campaignName.trim();
        if (name.length < 2) {
          setAuthStatusNote("Give the campaign a name.");
          return;
        }
        try {
          // One id for one campaign: a second try after a lost answer sends the same id and gets the same campaign.
          const key = `${targetProduct.id}|${campaignMarket}|${name}`;
          if (campaignAttempt.current?.key !== key) campaignAttempt.current = { key, id: crypto.randomUUID() };
          const made = await api.createCampaign(activeOrgId, {
            id: campaignAttempt.current.id,
            brandId: targetProduct.brandId,
            productId: targetProduct.id,
            name,
            targetMarket: campaignMarket,
          });
          if (authSessionRef.current !== sid) return;
          campaignAttempt.current = null;
          campaignId = made.campaign.id;
          // Kept even if the brief then fails, so a second try does not make the campaign twice.
          setCampaigns((prev) => [made.campaign, ...prev.filter((c) => c.id !== made.campaign.id)]);
          setBatchCampaign(made.campaign.id);
          setCampaignName("");
        } catch (err) {
          if (authSessionRef.current !== sid) return;
          // An id in use cannot be this campaign: the next try sends a new one.
          if (err instanceof ApiRequestError && err.code === "campaign_id_taken") campaignAttempt.current = null;
          // The answer may be lost after the campaign was saved. The next try sends the same id, so it is not made twice.
          setAuthStatusNote("Couldn't confirm the campaign. Tap Make drafts again; it is not made twice.");
          void api
            .listCampaigns(activeOrgId)
            .then((listed) => {
              if (authSessionRef.current === sid) setCampaigns(listed.campaigns);
            })
            .catch(() => undefined);
          return;
        }
      }
      try {
        const res = await api.createBatch(activeOrgId, {
          brandId: targetProduct.brandId,
          productId: targetProduct.id,
          treatment: batchTreatment,
          title,
          ...(campaignId ? { campaignId } : {}),
          ...(ideas ? { headline: title, ideas } : {}),
          look: batchLook,
          draftCount: count,
          prompt,
        });
        if (authSessionRef.current !== sid) return;
        // The first draft goes alone: what stops it (no key, no product photo) stops them all, and is said once.
        const queued = new Set<string>();
        const [first, ...rest] = res.drafts;
        try {
          if (first) {
            await api.queueRender(activeOrgId, first.id);
            queued.add(first.id);
            const sent = await Promise.allSettled(rest.map((d) => api.queueRender(activeOrgId, d.id)));
            sent.forEach((r, i) => r.status === "fulfilled" && queued.add(rest[i]!.id));
            const missed = rest.length + 1 - queued.size;
            if (missed > 0) {
              setAuthStatusNote(`${missed} of ${res.drafts.length} drafts did not start. Open each and tap Make image.`);
            }
          }
        } catch (err) {
          setAuthStatusNote(`Brief saved. ${renderBlockerNote(err)}`);
        }
        if (authSessionRef.current !== sid) return;
        setBatches((prev) => [{ id: res.batch.id, title: res.batch.title }, ...prev]);
        setBriefs((prev) => ({ ...prev, ...briefsOf([res.batch]) }));
        setSelectedBatchId(res.batch.id);
        setCreatives((prev) => [
          ...res.drafts.map((d) => ({
            id: d.id,
            batchId: d.batchId,
            brandId: targetProduct.brandId,
            ...creativeCopy(d, res.batch),
            treatment: d.treatment,
            stage: d.stage,
            width: d.width,
            height: d.height,
            productionState: queued.has(d.id) ? ("queued" as const) : d.productionState,
            qaStatus: d.qaStatus,
            approvalState: d.approvalState,
            approvalNote: d.approvalNote,
            ...refinedOf(d),
          })),
          ...prev,
        ]);
        setBatchTitle("");
        setIdeaWords([]);
        setBatchScene("");
        setShowNewDraft(false);
        pushAudit("batch.create", title);
        return;
      } catch (err) {
        if (authSessionRef.current !== sid) return;
        if (err instanceof ApiRequestError && err.code === "campaign_not_found") {
          // The campaign was archived or removed after this page loaded.
          setCampaigns((prev) => prev.map((c) => (c.id === campaignId ? { ...c, status: "archived" } : c)));
          setBatchCampaign("");
          setAuthStatusNote("That campaign is archived. Pick another campaign, or none.");
          return;
        }
        const code = err instanceof ApiRequestError ? err.code : undefined;
        if (code === "copy_excluded") setCopyBlocked(true);
        else if (code === "accent_colour_missing") setAuthStatusNote(ACCENT_COLOUR_MISSING);
        else setAuthStatusNote("Couldn't save the brief. Try again.");
        return;
      }
    }
    const selectedProduct = brandProducts.find((p) => p.id === batchProductId) ?? brandProducts[0];
    if (!selectedProduct) {
      setAuthStatusNote("Add a product in Brands first.");
      return;
    }
    const now = Date.now();
    const directionLabels = [
      "Studio table lighting",
      "Morning window key light",
      "Warm stone plinth",
      "Editorial cobalt contrast",
      "Soft amber rim light",
    ];
    const items: CreativeItem[] = Array.from({ length: count }, (_, idx) => {
      const dirIdx = Math.floor(idx / 2);
      const dirLabel = directionLabels[dirIdx % directionLabels.length];
      const idea = ideas?.[dirIdx];
      const review = copyForReview({ headline: idea?.headline ?? title, subline: idea?.subline }, idea?.headlineCase, idea?.sublineCase);
      return {
        id: `c-${now}-${idx + 1}`,
        brandId: activeBrandId || undefined,
        productName: selectedProduct?.name,
        directionIndex: dirIdx,
        title: idea ? review.headline : title,
        variantLabel: `Idea ${dirIdx + 1}, draft ${(idx % 2) + 1}`,
        subtitle: idea ? review.subline : `${dirLabel}.`,
        idea: idea && { ...idea, headline: idea.headline ?? title, subline: idea.subline ?? null, accentColour: selectedBrand?.accentColour },
        treatment: batchTreatment,
        stage: "draft",
        width: OUTPUT_TARGETS.draft.width,
        height: OUTPUT_TARGETS.draft.height,
        productionState: "review_ready",
        qaStatus: "pending",
        approvalState: "pending",
        palette: batchTreatment === "wild" ? ["#18241C", "#2E4735", "#F5F3EE"] : ["#1C1A17", "#3A2D21", "#F5F3EE"],
      };
    });
    setCreatives((prev) => [...items, ...prev]);
    setBatchTitle("");
    setIdeaWords([]);
    setShowNewDraft(false);
    if (liveConfig) {
      setAuthStatusNote(
        `${count} demo drafts made. Sign in to save real work.`,
      );
    }
    pushAudit("batch.create", `${title}, ${count} drafts`);
  }

  function handleRunQa(id: string, pass: boolean) {
    if (liveConfig && accessToken && activeOrgId) return;
    setCreatives((prev) =>
      prev.map((c) =>
        c.id === id ? { ...c, qaStatus: pass ? "pass" : "fail", apcaLc: pass ? 74.2 : 28.0 } : c,
      ),
    );
    pushAudit(pass ? "creative.qa_pass" : "creative.qa_fail", draftTitle(id));
  }

  async function refreshLiveCreatives() {
    if (!liveConfig || !accessToken || !activeOrgId) return;
    const sid = authSessionRef.current;
    try {
      const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
      const [batchRes, creativeRes] = await Promise.all([
        api.listBatches(activeOrgId),
        api.listCreatives(activeOrgId),
      ]);
      if (authSessionRef.current !== sid) return;
      const byBatch = new Map(batchRes.batches.map((b) => [b.id, b]));
      const byId = new Map(creativeRes.creatives.map((c) => [c.id, c]));
      setCreatives(
        creativeRes.creatives.map((c) => ({
          id: c.id,
          batchId: c.batchId,
          brandId: byBatch.get(c.batchId)?.brandId,
          ...creativeCopy(c, byBatch.get(c.batchId), byId),
          treatment: c.treatment,
          stage: c.stage,
          width: c.width,
          height: c.height,
          productionState: c.productionState,
          qaStatus: c.qaStatus,
          approvalState: c.approvalState,
          approvalNote: c.approvalNote,
          rejectKinds: c.rejectKinds,
          failureReason: c.failureReason,
          createdAt: c.createdAt,
          ...refinedOf(c),
        })),
      );
      setBriefs(briefsOf(batchRes.batches));
    } catch {
      if (authSessionRef.current === sid) setAuthStatusNote("Couldn't load drafts. Try again.");
    }
  }

  async function handleQueueLiveRender(id: string) {
    if (!liveConfig || !accessToken || !activeOrgId) return;
    if (queuingRenderIdsRef.current.has(id)) return;
    queuingRenderIdsRef.current.add(id);
    const sid = authSessionRef.current;
    try {
      const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
      await api.queueRender(activeOrgId, id);
      if (authSessionRef.current !== sid) return;
      setCreatives((prev) =>
        prev.map((c) => (c.id === id ? { ...c, productionState: "queued" } : c)),
      );
      setAuthStatusNote(null);
      pushAudit("creative.render_queued", draftTitle(id));
    } catch (err) {
      if (authSessionRef.current === sid) {
        setAuthStatusNote(renderBlockerNote(err));
      }
    } finally {
      queuingRenderIdsRef.current.delete(id);
    }
  }

  async function loadChangeRequests(creativeId: string) {
    if (!liveConfig || !accessToken || !activeOrgId) return;
    const sid = authSessionRef.current;
    try {
      const res = await new PapaApiClient(liveConfig.apiUrl, accessToken).listChangeRequests(activeOrgId, creativeId);
      if (authSessionRef.current !== sid) return;
      setChangeRequests((prev) => [...res.changeRequests, ...prev.filter((r) => r.creativeId !== creativeId)]);
    } catch {
      // The list is extra. The ad still opens without it.
    }
  }

  async function handleResolveChange(request: ChangeRequest, status: ChangeRequestStatus) {
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      try {
        await new PapaApiClient(liveConfig.apiUrl, accessToken).resolveChangeRequest(activeOrgId, request.id, status);
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Couldn't save that. Try again.");
        return;
      }
      if (authSessionRef.current !== sid) return;
    }
    setChangeRequests((prev) => prev.map((r) => (r.id === request.id ? { ...r, status } : r)));
  }

  async function handleSetApproval(
    id: string,
    approvalState: ApprovalState,
    ask?: { kinds: ChangeCategory[]; note: string },
    rejectKinds: RejectKind[] = [],
  ): Promise<boolean> {
    const note = ask?.note.trim() ?? "";
    const changes = ask ? changePoints(ask.kinds, note) : [];
    const reasons = approvalState === "rejected" ? rejectKinds : [];
    const wasRejected = creatives.find((c) => c.id === id)?.approvalState === "rejected";
    const auditAction =
      approvalState === "approved"
        ? "creative.approved"
        : approvalState === "rejected"
          ? wasRejected
            ? "creative.reject_reasons"
            : "creative.rejected"
          : approvalState === "pending"
            ? "creative.approval"
            : "creative.changes_requested";
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.setApproval(activeOrgId, id, approvalState, shownMediaKeysRef.current[id], {
          ...(note ? { note } : {}),
          ...(changes.length ? { changes } : {}),
          ...(reasons.length ? { rejectKinds: reasons } : {}),
        });
        if (authSessionRef.current !== sid) return false;
        if (changes.length) void loadChangeRequests(id);
        setCreatives((prev) =>
          prev.map((c) =>
            c.id === id
              ? {
                  ...c,
                  productionState: res.creative.productionState,
                  qaStatus: res.creative.qaStatus,
                  approvalState: res.creative.approvalState,
                  approvalNote: res.creative.approvalNote,
                  rejectKinds: res.creative.rejectKinds ?? [],
                }
              : c,
          ),
        );
        pushAudit(auditAction, draftTitle(id));
        return authSessionRef.current === sid;
      } catch (err) {
        if (authSessionRef.current === sid) {
          if (err instanceof ApiRequestError && (err.code === "has_final" || err.code === "is_final")) {
            setAuthStatusNote(APPROVAL_REFUSALS[err.code]);
          } else if (err instanceof ApiRequestError && err.status === 409) {
            setAuthStatusNote("This image changed. Look at the new one, then decide.");
            void handleOpenLightbox(id);
          } else {
            setAuthStatusNote("Couldn't save your decision. Try again.");
          }
        }
        return false;
      }
    }
    setCreatives((prev) => prev.map((c) => (c.id === id ? { ...c, approvalState, approvalNote: note || null, rejectKinds: reasons } : c)));
    const askedAt = new Date().toISOString();
    setChangeRequests((prev) => [
      ...changes.map((point, i) => ({
        id: `cr-${Date.now()}-${i}`,
        creativeId: id,
        category: point.category,
        note: point.note ?? null,
        status: "open" as const,
        source: "workspace" as const,
        actor: "you",
        createdAt: askedAt,
      })),
      ...prev,
    ]);
    pushAudit(auditAction, draftTitle(id));
    return true;
  }

  async function handlePromoteFinal(item: CreativeItem) {
    if (!canPromoteToFinal(item) || item.stage !== "draft" || hasFinal(item)) return;
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.promoteFinal(activeOrgId, item.id);
        if (authSessionRef.current !== sid) return;
        let finalState: ProductionState = res.creative.productionState;
        try {
          await api.queueRender(activeOrgId, res.creative.id);
          finalState = "queued";
        } catch (err) {
          if (authSessionRef.current !== sid) return;
          setAuthStatusNote(err instanceof ApiRequestError && err.code === "copy_excluded" ? COPY_EXCLUDED : "Full-size ad added. Tap Make image.");
        }
        if (authSessionRef.current !== sid) return;
        const liveFinal: CreativeItem = {
          ...item,
          id: res.creative.id,
          stage: "final",
          width: res.creative.width,
          height: res.creative.height,
          productionState: finalState,
          qaStatus: res.creative.qaStatus,
          approvalState: res.creative.approvalState,
          approvalNote: res.creative.approvalNote,
          // Promotion adds a record. Only the file copy gives the final its own image.
          hasImage: false,
          mediaKey: null,
          spare: false,
          hasPrevious: false,
          sourceDraftId: res.creative.sourceDraftId,
          sourceRound: res.creative.sourceRound,
        };
        setCreatives((prev) => [liveFinal, ...prev]);
        pushAudit("creative.promote_final", item.title);
        return;
      } catch (err) {
        if (authSessionRef.current === sid) {
          setAuthStatusNote(err instanceof ApiRequestError && err.code === "copy_excluded" ? COPY_EXCLUDED : "Couldn't make the final. Try again.");
        }
        return;
      }
    }
    const finalItem: CreativeItem = {
      ...item,
      id: `c-${Date.now()}`,
      stage: "final",
      width: OUTPUT_TARGETS.final.width,
      height: OUTPUT_TARGETS.final.height,
      productionState: "completed",
      approvalState: "approved",
      qaStatus: "pass",
      hasPrevious: false,
      sourceDraftId: item.id,
      sourceRound: item.refinementRound ?? 0,
    };
    setCreatives((prev) => [finalItem, ...prev]);
    pushAudit("creative.promote_final", item.title);
  }

  const activeBrandFont = brands.find((b) => b.id === activeBrandId)?.fontFamily ?? "";
  const activeBrandColour = brands.find((b) => b.id === activeBrandId)?.accentColour ?? "";
  useEffect(() => {
    setColourDraft(activeBrandColour);
    if (!activeBrandColour) {
      setIdeaWords((prev) => prev.map((words) => ({ ...words, accentWord: undefined })));
    }
  }, [activeBrandId, activeBrandColour]);
  useEffect(() => {
    setIdeaWords([]);
  }, [activeBrandId]);
  useEffect(() => {
    setFontDraft(activeBrandFont);
  }, [activeBrandId, activeBrandFont]);

  // The product whose label words are shown: the chosen one, else the brand's first.
  const labelBrandProducts = products.filter((p) => p.brandId === activeBrandId);
  const labelProduct = labelBrandProducts.find((p) => p.id === labelProductId) ?? labelBrandProducts[0];
  const labelProductText = labelProduct?.labelText ?? "";
  useEffect(() => {
    setLabelDraft(labelProductText);
  }, [labelProduct?.id, labelProductText]);

  async function handleSaveLabel(e: FormEvent) {
    e.preventDefault();
    if (!labelProduct) return;
    const lines = labelDraft.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length > 30 || labelDraft.trim().length > 1500) {
      setAuthStatusNote("Keep it to 30 lines and 1,500 characters: the words on the front only.");
      return;
    }
    const labelText = lines.length ? lines.join("\n") : null;
    if (labelSaving) return;
    if (liveConfig && accessToken && activeOrgId) {
      const sid = authSessionRef.current;
      setLabelSaving(true);
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        await api.updateProductLabel(activeOrgId, labelProduct.id, labelText);
        if (authSessionRef.current !== sid) return;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("The label words were not saved. Try again.");
        return;
      } finally {
        setLabelSaving(false);
      }
    }
    setProducts((prev) => prev.map((p) => (p.id === labelProduct.id ? { ...p, labelText: labelText ?? undefined } : p)));
    setAuthStatusNote(labelText ? `Label words saved for ${labelProduct.name}.` : `Label words cleared for ${labelProduct.name}.`);
  }

  async function handleSaveFont(e: FormEvent) {
    e.preventDefault();
    const name = fontDraft.trim().replace(/\s+/g, " ");
    const targetBrandId = activeBrandId || brands[0]?.id;
    if (!targetBrandId) return;
    if (name && !/^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/.test(name)) {
      setAuthStatusNote("Use the font's name as Google Fonts shows it, e.g. DM Sans.");
      return;
    }
    const fontFamily = name || null;
    if (liveConfig && accessToken && activeOrgId) {
      const sid = authSessionRef.current;
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        await api.updateBrand(activeOrgId, targetBrandId, { fontFamily });
        if (authSessionRef.current !== sid) return;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("The font was not saved. Try again.");
        return;
      }
    }
    setBrands((prev) => prev.map((b) => (b.id === targetBrandId ? { ...b, fontFamily } : b)));
    setAuthStatusNote(fontFamily ? `Font saved: ${fontFamily}.` : "Font cleared. Ads use the house font.");
  }

  async function saveBrandRules(brandId: string, change: Pick<UpdateBrandInput, "noLogo" | "excludedPhrases">) {
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      await new PapaApiClient(liveConfig.apiUrl, accessToken).updateBrand(activeOrgId, brandId, change);
      if (authSessionRef.current !== sid) return;
    }
    setBrands((prev) => prev.map((brand) => brand.id === brandId ? { ...brand, ...change } : brand));
  }

  async function handleSaveColour(e: FormEvent) {
    e.preventDefault();
    const accentColour = colourDraft.trim() || null;
    if (accentColour && !AccentColourSchema.safeParse(accentColour).success) {
      setAuthStatusNote("Use a hex colour such as #AF3100.");
      return;
    }
    const targetBrandId = selectedBrand?.id;
    if (!targetBrandId) return;
    if (liveConfig && accessToken && activeOrgId) {
      const sid = authSessionRef.current;
      try {
        await new PapaApiClient(liveConfig.apiUrl, accessToken).updateBrand(activeOrgId, targetBrandId, { accentColour });
        if (authSessionRef.current !== sid) return;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("The colour was not saved. Try again.");
        return;
      }
    }
    setBrands((prev) => prev.map((b) => (b.id === targetBrandId ? { ...b, accentColour } : b)));
    setAuthStatusNote(accentColour ? "Accent colour saved." : "Accent colour cleared.");
  }

  async function handleAddVisualRef(e: FormEvent) {
    e.preventDefault();
    const label = refLabel.trim();
    const targetBrandId = activeBrandId || brands[0]?.id;
    if (label.length < 2 || !targetBrandId) return;
    const brandProductsList = products.filter((p) => p.brandId === targetBrandId);
    const chosenProductId = brandProductsList.find((p) => p.id === refProductId)?.id;
    // A logo is for all products of the brand unless the user picks one product.
    const targetProductId = refKind === "logo" ? chosenProductId : (chosenProductId ?? brandProductsList[0]?.id);
    if (refKind === "product_lock" && !targetProductId) {
      setAuthStatusNote("Add a product first.");
      return;
    }
    const contentType: "image/png" | "image/jpeg" | "image/webp" =
      refFile?.type === "image/jpeg"
        ? "image/jpeg"
        : refFile?.type === "image/webp"
          ? "image/webp"
          : "image/png";

    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      if (!refFile) {
        setAuthStatusNote("Choose a PNG, JPEG, or WebP file.");
        return;
      }
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const created = await api.createVisualReference(activeOrgId, targetBrandId, {
          productId: targetProductId,
          kind: refKind,
          label,
          contentType,
        });
        if (authSessionRef.current !== sid) return;
        let finalStatus = created.reference.status;
        let dimensions: string | undefined;
        if (created.uploadUrl && refFile) {
          const putRes = await fetch(created.uploadUrl, {
            method: "PUT",
            headers: { "Content-Type": contentType },
            body: refFile,
          });
          if (putRes.ok) {
            const verified = await api.verifyVisualReference(activeOrgId, targetBrandId, created.reference.id);
            if (authSessionRef.current !== sid) return;
            finalStatus = verified.reference.status;
            if (verified.reference.width && verified.reference.height) {
              dimensions = `${verified.reference.width} × ${verified.reference.height}`;
            }
          }
        }
        if (authSessionRef.current !== sid) return;
        setVisualRefs((prev) => [
          {
            id: created.reference.id,
            brandId: created.reference.brandId,
            productId: created.reference.productId,
            kind: created.reference.kind,
            label: created.reference.label,
            status: finalStatus,
            dimensions,
          },
          ...prev,
        ]);
        pushAudit("visual_reference.create", label);
        setRefLabel("");
        setRefFile(null);
        if (refFileInputRef.current) refFileInputRef.current.value = "";
        return;
      } catch {
        if (authSessionRef.current === sid) {
          setAuthStatusNote("Couldn't upload the photo. Try again.");
        }
        return;
      }
    }

    setVisualRefs((prev) => [
      {
        id: `vr-${Date.now()}`,
        brandId: targetBrandId,
        productId: targetProductId,
        kind: refKind,
        label,
        status: "verified",
        dimensions: "1200 × 1500",
      },
      ...prev,
    ]);
    pushAudit("visual_reference.create", label);
    if (liveConfig && !accessToken) {
      setAuthStatusNote("Added to the demo. Sign in to upload for real.");
    }
    setRefLabel("");
    setRefFile(null);
    if (refFileInputRef.current) refFileInputRef.current.value = "";
  }

  async function handleWorkspaceSearch(e: FormEvent) {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) {
      setSearchHits([]);
      return;
    }
    if (liveConfig && accessToken && activeOrgId) {
      const sid = authSessionRef.current;
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.searchWorkspace(activeOrgId, q, activeBrandId || undefined);
        if (authSessionRef.current !== sid) return;
        setSearchHits(res.hits);
        return;
      } catch {
        if (authSessionRef.current === sid) {
          setAuthStatusNote("Search failed. Try again.");
        }
        return;
      }
    }
    const lower = q.toLowerCase();
    const localHits = [
      ...brands
        .filter((b) => b.name.toLowerCase().includes(lower))
        .map((b) => ({ entityType: "brand", entityId: b.id, title: b.name, snippet: b.slug })),
      ...products
        .filter((p) => p.name.toLowerCase().includes(lower))
        .map((p) => ({ entityType: "product", entityId: p.id, title: p.name, snippet: p.productUrl ?? "Product" })),
      ...facts
        .filter((f) => f.claim.toLowerCase().includes(lower))
        .map((f) => ({
          entityType: "fact",
          entityId: f.id,
          title: f.claim,
          snippet: f.verified ? "Verified fact" : "Unverified",
        })),
      ...visualRefs
        .filter((r) => r.label.toLowerCase().includes(lower))
        .map((r) => ({ entityType: "visual_reference", entityId: r.id, title: r.label, snippet: r.kind === "product_lock" ? "Product photo" : r.kind === "logo" ? "Logo" : r.kind === "packaging" ? "Packaging" : "Photo" })),
    ];
    setSearchHits(localHits);
  }

  async function handleCreateShare(e: FormEvent) {
    e.preventDefault();
    const label = shareLabel.trim();
    if (label.length < 2) return;
    const sid = authSessionRef.current;
    if (liveConfig) {
      if (!accessToken || !activeOrgId) {
        setAuthStatusNote("Sign in to make review links.");
        return;
      }
      const targetBatchId = selectedBatchId || batches[0]?.id;
      if (!targetBatchId) {
        setAuthStatusNote("Make a brief in Studio first.");
        return;
      }
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.createShare(activeOrgId, targetBatchId, label, !shareViewOnly);
        if (authSessionRef.current !== sid) return;
        setShares((prev) => [
          {
            id: res.share.id,
            label: res.share.label,
            status: res.share.status,
            viewOnly: !res.share.canApprove,
            reviewPath: `${window.location.origin}${res.reviewPath}`,
            copyable: true,
          },
          ...prev,
        ]);
        setShareLabel("");
        setShareViewOnly(false);
        pushAudit("share.create", label);
        return;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Couldn't make the link. Try again.");
        return;
      }
    }
    const item: ShareItem = {
      id: `sh-${Date.now()}`,
      label,
      status: "active",
      viewOnly: shareViewOnly,
      reviewPath: `${window.location.origin}/r/papa_sh_demo_${shareViewOnly ? "view_" : ""}${Math.random().toString(36).slice(2, 12)}`,
    };
    setShares((prev) => [item, ...prev]);
    setShareLabel("");
    setShareViewOnly(false);
    pushAudit("share.create", label);
  }

  async function handleRevokeShare(id: string) {
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        await api.revokeShare(activeOrgId, id);
        if (authSessionRef.current !== sid) return;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Couldn't switch off the link. Try again.");
        return;
      }
    }
    setShares((prev) => prev.map((s) => (s.id === id ? { ...s, status: "revoked" } : s)));
    pushAudit("share.revoke", shares.find((x) => x.id === id)?.label ?? "Review link");
  }

  async function handleCreateExport(scope: "org_snapshot" | "batch_pack") {
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      const targetBatchId = scope === "batch_pack" ? selectedBatchId || batches[0]?.id : undefined;
      if (scope === "batch_pack" && !targetBatchId) {
        setAuthStatusNote("Make a brief in Studio first.");
        return;
      }
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.createExport(activeOrgId, scope, targetBatchId);
        if (authSessionRef.current !== sid) return;
        setExportsList((prev) => [
          {
            id: res.export.id,
            scope: res.export.scope,
            status: "completed",
            createdAt: new Date(res.export.createdAt).toLocaleTimeString(),
            downloadUrl: res.downloadUrl,
          },
          ...prev,
        ]);
        pushAudit("export.create", scope === "batch_pack" ? "Brief" : "Workspace");
        return;
      } catch (err) {
        if (authSessionRef.current === sid) {
          setAuthStatusNote(
            err instanceof ApiRequestError && err.status === 409
              ? "Nothing to download yet. Approve a full-size ad first."
              : "Export failed. Try again.",
          );
        }
        return;
      }
    }
    const item: ExportItem = {
      id: `exp-${Date.now()}`,
      scope,
      status: "completed",
      createdAt: new Date().toLocaleTimeString(),
    };
    setExportsList((prev) => [item, ...prev]);
    pushAudit("export.create", scope === "batch_pack" ? "Brief" : "Workspace");
  }

  async function handleDownloadExport(exportId: string) {
    if (!liveConfig || !accessToken || !activeOrgId) return;
    const sid = authSessionRef.current;
    try {
      const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
      const { downloadUrl } = await api.getExportDownload(activeOrgId, exportId);
      if (authSessionRef.current !== sid) return;
      window.open(downloadUrl, "_blank", "noopener,noreferrer");
    } catch {
      if (authSessionRef.current === sid) setAuthStatusNote("Couldn't get the download. Try again.");
    }
  }

  async function handleAddBrand(e: FormEvent) {
    e.preventDefault();
    if (isLiveConnected && !allBrands) return;
    const name = brandName.trim();
    if (name.length < 2) return;
    const sid = authSessionRef.current;
    let id = `b-${Date.now()}`;
    let slug = slugify(name) || id;
    if (liveConfig) {
      if (!accessToken || !activeOrgId) {
        setAuthStatusNote("Sign in to save brands.");
        return;
      }
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.createBrand(activeOrgId, name, slug);
        if (authSessionRef.current !== sid) return;
        id = res.brand.id;
        slug = res.brand.slug;
      } catch (err) {
        const full = err instanceof ApiRequestError && err.code === "brand_limit";
        if (authSessionRef.current === sid) setAuthStatusNote(full ? BRAND_LIMIT_NOTE : "Couldn't add the brand. Try again.");
        return;
      }
    }
    setBrands((prev) => [{ id, name, slug }, ...prev]);
    setActiveBrandId(id);
    setProductBrandId(id);
    setFactBrandId(id);
    setBrandName("");
    pushAudit("brand.create", name);
  }

  async function handleAddProduct(e: FormEvent) {
    e.preventDefault();
    const name = productName.trim();
    const targetBrandId = activeBrandId || productBrandId;
    if (name.length < 2 || !targetBrandId) return;
    const sid = authSessionRef.current;
    let id = `p-${Date.now()}`;
    if (liveConfig) {
      if (!accessToken || !activeOrgId) {
        setAuthStatusNote("Sign in to save products.");
        return;
      }
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.createProduct(
          activeOrgId,
          targetBrandId,
          name,
          slugify(name) || `prod-${Date.now()}`,
        );
        if (authSessionRef.current !== sid) return;
        id = res.product.id;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Couldn't add the product. Try again.");
        return;
      }
    }
    setProducts((prev) => [{ id, brandId: targetBrandId, name }, ...prev]);
    setBatchProductId(id);
    setProductName("");
    pushAudit("product.create", name);
  }

  function isValidHttpUrl(raw: string): boolean {
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
      return false;
    }
  }

  async function handleAddFact(e: FormEvent) {
    e.preventDefault();
    const claim = factClaim.trim();
    const targetBrandId = activeBrandId || factBrandId;
    if (claim.length < 3 || !targetBrandId) return;
    const sid = authSessionRef.current;
    const rawUrl = factUrl.trim();
    let verified = rawUrl.length > 0 && isValidHttpUrl(rawUrl);
    let id = `f-${Date.now()}`;
    let sourceUrl: string | undefined = verified ? rawUrl : undefined;
    if (liveConfig) {
      if (!accessToken || !activeOrgId) {
        setAuthStatusNote("Sign in to save facts.");
        return;
      }
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.addFact(activeOrgId, targetBrandId, claim, sourceUrl);
        if (authSessionRef.current !== sid) return;
        id = res.fact.id;
        verified = res.fact.verified;
        sourceUrl = res.fact.sourceUrl ?? undefined;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Couldn't save the fact. Try again.");
        return;
      }
    }
    setFacts((prev) => [{ id, brandId: targetBrandId, claim, sourceUrl, verified }, ...prev]);
    setFactClaim("");
    setFactUrl("");
    pushAudit("brand_fact.add", verified ? "Verified" : "Unverified");
  }

  const bindKeySetupInput = (provider: ProviderName) => (el: HTMLInputElement | null) => {
    if (provider === "fal") falKeyInputRef.current = el;
    else parallelKeyInputRef.current = el;
    if (
      el &&
      pendingKeySetup &&
      tab === "settings" &&
      activeOrgId === pendingKeySetup.orgId &&
      pendingKeySetup.provider === provider &&
      focusedKeySetupTokenRef.current !== pendingKeySetup.token
    ) {
      focusedKeySetupTokenRef.current = pendingKeySetup.token;
      el.focus();
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  };

  useEffect(() => {
    if (!pendingKeySetup || tab !== "settings" || activeOrgId !== pendingKeySetup.orgId) return;
    if (yourRole !== "owner" && yourRole !== "admin") return;
    if (focusedKeySetupTokenRef.current === pendingKeySetup.token) return;
    const input = pendingKeySetup.provider === "fal" ? falKeyInputRef.current : parallelKeyInputRef.current;
    if (!input) return;
    focusedKeySetupTokenRef.current = pendingKeySetup.token;
    input.focus();
    input.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [pendingKeySetup, tab, activeOrgId, yourRole, accessToken]);

  async function handleSaveKey(provider: ProviderName, raw: string, clear: () => void) {
    if (savingKeyProvider !== null) return;
    const trimmed = raw.trim();
    if (trimmed.length < 8) return;
    const sid = authSessionRef.current;
    let hint = maskKey(trimmed);
    let updatedAt = new Date().toLocaleTimeString();
    const useSetupLink =
      pendingKeySetup !== null &&
      pendingKeySetup.orgId === activeOrgId &&
      pendingKeySetup.provider === provider;
    if (liveConfig) {
      if (!accessToken || !activeOrgId) {
        setAuthStatusNote("Sign in to save keys.");
        return;
      }
      setSavingKeyProvider(provider);
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = useSetupLink
          ? await api.consumeKeySetupLink(pendingKeySetup.token, provider, trimmed)
          : await api.saveByok(activeOrgId, provider, trimmed);
        if (authSessionRef.current !== sid) return;
        hint = res.credential.keyHint;
        updatedAt = new Date(res.credential.updatedAt).toLocaleTimeString();
        if (useSetupLink) {
          forgetKeySetupToken();
          setPendingKeySetup(null);
          setAuthStatusNote(
            provider === "fal"
              ? "fal.ai key saved. Return to your AI app to continue."
              : "Parallel key saved. Return to your AI app to continue.",
          );
        }
      } catch (err) {
        if (authSessionRef.current !== sid) return;
        if (useSetupLink && err instanceof ApiRequestError && (err.status === 404 || err.status === 410)) {
          forgetKeySetupToken();
          setPendingKeySetup(null);
          setAuthStatusNote("This key setup link has expired or was already used. Ask your AI app for a fresh one or save your key here.");
          return;
        }
        if (err instanceof ApiRequestError && err.code === "email_code_required") {
          setAuthStatusNote("Enter the code from your email to save your key.");
          return;
        }
        if (
          err instanceof ApiRequestError &&
          (err.code === "plan_required" || err.code === "plan_ended" || err.code === "payment_disputed")
        ) {
          setAuthStatusNote(err.message || "This workspace needs an active plan before you can save a key.");
          return;
        }
        setAuthStatusNote("Couldn't save the key. Try again.");
        return;
      } finally {
        setSavingKeyProvider(null);
      }
    }
    setByok((prev) => [
      { provider, keyHint: hint, updatedAt },
      ...prev.filter((item) => item.provider !== provider),
    ]);
    clear();
    pushAudit("byok.store", provider === "fal" ? "fal.ai" : "Parallel");
  }

  async function handleDeleteKey(provider: ProviderName) {
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        await api.deleteByok(activeOrgId, provider);
        if (authSessionRef.current !== sid) return;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Couldn't remove the key. Try again.");
        return;
      }
    }
    setByok((prev) => prev.filter((item) => item.provider !== provider));
    pushAudit("byok.delete", provider === "fal" ? "fal.ai" : "Parallel");
  }

  async function handleRevokeGrant(id: string) {
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        await api.revokeGrant(activeOrgId, id);
        if (authSessionRef.current !== sid) return;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Couldn't disconnect. Try again.");
        return;
      }
    }
    setGrants((prev) => prev.map((g) => (g.id === id ? { ...g, status: "revoked" } : g)));
    pushAudit("agent_grant.revoke", "AI access");
  }

  async function handleOpenLightbox(creativeId: string) {
    setLightboxCreativeId(creativeId);
    closeAsk();
    if (!liveConfig || !accessToken || !activeOrgId) return;
    void loadChangeRequests(creativeId);
    // The contact sheet may already hold a local copy: it never runs out, so use it.
    const local = localImagesRef.current[`current:${creativeId}`];
    if (local && mediaUrls[creativeId] === local && !brokenMedia[creativeId]) return;
    await loadMedia(creativeId);
  }

  /** Asks for a link to the draft's image. True when one came. */
  async function loadMedia(creativeId: string): Promise<boolean> {
    if (!liveConfig || !accessToken || !activeOrgId) return false;
    const sid = authSessionRef.current;
    try {
      const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
      const res = await api.getCreativeMedia(activeOrgId, creativeId);
      if (authSessionRef.current !== sid) return false;
      const shown = await localCopy(res.url);
      if (authSessionRef.current !== sid) {
        if (shown.startsWith("blob:")) URL.revokeObjectURL(shown);
        return false;
      }
      keepLocal(`current:${creativeId}`, shown);
      setBrokenMedia((prev) => {
        if (!prev[creativeId]) return prev;
        const next = { ...prev };
        delete next[creativeId];
        return next;
      });
      // The key counts as seen only when the browser has drawn this image (see onLoad).
      delete shownMediaKeysRef.current[creativeId];
      pendingMediaKeysRef.current[creativeId] = { url: shown, mediaKey: res.mediaKey };
      mediaIssuedAtRef.current[shown] = Date.now();
      setMediaUrls((prev) => ({ ...prev, [creativeId]: shown }));
      return true;
    } catch {
      if (authSessionRef.current !== sid) return false;
      setMediaUrls((prev) => {
        if (!(creativeId in prev)) return prev;
        const next = { ...prev };
        delete next[creativeId];
        return next;
      });
      return false;
    }
  }

  // After your own role drops, an earlier choice may be one you can no longer give. Fall back to Member.
  const shownInviteRole: MemberRole = canManageRole(yourRole, inviteRole) ? inviteRole : "member";

  const signedInManager = Boolean(liveConfig && accessToken && (yourRole === "owner" || yourRole === "admin"));
  const mayEditItems = yourRole === "owner" || yourRole === "admin" || yourRole === "member";

  const [showAllActivity, setShowAllActivity] = useState(false);
  const [activityFailed, setActivityFailed] = useState(false);
  const [activityLoading, setActivityLoading] = useState(false);
  const [nextBefore, setNextBefore] = useState<string>();
  const activityRequest = useRef(0);

  const loadActivity = useCallback(async (before?: string) => {
    if (!signedInManager || !liveConfig || !accessToken || !activeOrgId) return;
    const request = ++activityRequest.current;
    setActivityFailed(false);
    setActivityLoading(true);
    try {
      const page = await new PapaApiClient(liveConfig.apiUrl, accessToken).listAuditEvents(activeOrgId, before);
      if (request !== activityRequest.current) return;
      const entries = page.events.map(activityItem);
      setAudits((current) => before ? [...current, ...entries] : entries);
      setNextBefore(page.nextBefore);
    } catch {
      if (request === activityRequest.current) setActivityFailed(true);
    } finally {
      if (request === activityRequest.current) setActivityLoading(false);
    }
  }, [signedInManager, liveConfig, accessToken, activeOrgId]);

  // A connected app can change the workspace while Studio is open.
  useEffect(() => {
    if (tab !== "settings" || firstLoad || !signedInManager) return;
    setShowAllActivity(false);
    setNextBefore(undefined);
    void loadActivity();
    return () => {
      activityRequest.current += 1;
    };
  }, [tab, firstLoad, signedInManager, loadActivity]);

  function renderActivity(inSettings: boolean) {
    const visible = inSettings && showAllActivity ? audits : audits.slice(0, 5);
    return (
      <section className="min-w-0 space-y-3 rounded-[20px] bg-secondary p-5">
        <h2 className="text-[17px] font-medium tracking-[-0.01em]">{inSettings ? "Activity" : "Recent activity"}</h2>
        {!visible.length && !activityLoading && !activityFailed && <p className="text-[13px] text-muted-foreground">No activity yet.</p>}
        {visible.length > 0 && (
          <ul className="divide-y divide-border rounded-2xl bg-card text-[12px]">
            {visible.map((ev) => {
              const actor = activityActor(ev, members);
              return (
                <li key={ev.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    <p className="font-medium text-foreground">
                      {ev.via ? (ev.outcome === "approved" ? "Client approved" : "Client asked for changes") : activityLabel(ev)}
                    </p>
                    {actor && <p>{actor}</p>}
                    <p dir="auto" className="text-muted-foreground first-letter:uppercase">
                      {auditTargetName(ev)}
                      {ev.via ? `, on the link "${ev.via}"` : ""}
                    </p>
                  </div>
                  <span className="shrink-0 text-[11px] text-muted-foreground">{ev.at}</span>
                </li>
              );
            })}
          </ul>
        )}
        {inSettings && activityLoading && <p role="status" className="text-[13px]">Loading activity...</p>}
        {inSettings && activityFailed && <p role="status" className="text-[13px]">Could not load activity.</p>}
        {inSettings && (audits.length > 5 || activityFailed) && (
          <div className="flex flex-wrap gap-2">
            {audits.length > 5 && (
              <Button variant="secondary" className="min-h-11" aria-expanded={showAllActivity} onClick={() => setShowAllActivity(!showAllActivity)}>
                {showAllActivity ? "Show less" : `Show last ${audits.length}`}
              </Button>
            )}
            {(activityFailed || (showAllActivity && nextBefore)) && (
              <Button variant="secondary" className="min-h-11" disabled={activityLoading} onClick={() => void loadActivity(nextBefore)}>
                {activityFailed ? "Try again" : "Show older"}
              </Button>
            )}
          </div>
        )}
      </section>
    );
  }

  // The list of deleted items is read each time Settings opens, so it is never older than the screen.
  useEffect(() => {
    if (tab !== "settings" || !liveConfig || !accessToken || !activeOrgId || !mayEditItems) return;
    let stale = false;
    setDeletedItems(null);
    new PapaApiClient(liveConfig.apiUrl, accessToken).listDeletedItems(activeOrgId).then(
      (bin) => {
        if (stale) return;
        setDeletedItems(bin.deleted);
        setDeletedItemsTruncated(bin.truncated);
      },
      () => !stale && setDeletedItems("failed"),
    );
    return () => {
      stale = true;
    };
  }, [tab, liveConfig, accessToken, activeOrgId, mayEditItems, deletedItemsTry]);

  // After each of these the page loads again, so every list comes from the server as it now is.
  function switchWorkspace(orgId: string) {
    if (orgId !== activeOrgId && workspaces.some((org) => org.id === orgId)) {
      reloadWorkspace(authSessionRef, orgId);
    }
  }

  async function handleDeleteWorkspace() {
    if (!liveConfig || !accessToken || !activeOrgId || !activeOrgSlug) return;
    const sid = authSessionRef.current;
    try {
      await new PapaApiClient(liveConfig.apiUrl, accessToken).closeOrg(activeOrgId, activeOrgSlug);
      if (sid === authSessionRef.current) reloadWorkspace(authSessionRef);
    } catch {
      setDeleteNote("That did not work. Try again.");
    }
  }
  async function handleRestoreWorkspace(org: ClosedOrg) {
    if (!liveConfig || !accessToken) return;
    const sid = authSessionRef.current;
    await new PapaApiClient(liveConfig.apiUrl, accessToken).restoreOrg(org.id);
    if (sid === authSessionRef.current) reloadWorkspace(authSessionRef, org.id);
  }
  async function handleRemoveWorkspace(org: ClosedOrg) {
    if (!liveConfig || !accessToken) return;
    const sid = authSessionRef.current;
    await new PapaApiClient(liveConfig.apiUrl, accessToken).removeClosedOrg(org.id, org.slug);
    if (sid === authSessionRef.current) reloadWorkspace(authSessionRef);
  }
  async function handleDeleteItem(kind: DeletedItem["kind"], itemId: string) {
    if (!liveConfig || !accessToken || !activeOrgId) return;
    await new PapaApiClient(liveConfig.apiUrl, accessToken).deleteItem(activeOrgId, kind, itemId);
    window.location.reload();
  }
  async function handleRestoreItem(item: DeletedItem) {
    if (!liveConfig || !accessToken || !activeOrgId) return;
    await new PapaApiClient(liveConfig.apiUrl, accessToken).restoreDeletedItem(activeOrgId, item.id);
    window.location.reload();
  }
  async function handleStartNewWorkspace() {
    if (!liveConfig || !accessToken) return;
    const sid = authSessionRef.current;
    const made = await new PapaApiClient(liveConfig.apiUrl, accessToken).createOrg("My Studio", `studio-${Math.random().toString(36).slice(2, 8)}`);
    if (sid === authSessionRef.current) reloadWorkspace(authSessionRef, made.org.id);
  }

  const [devicesNote, setDevicesNote] = useState<string | null>(null);
  async function handleForgetDevices() {
    if (!liveConfig || !accessToken) return;
    try {
      await new PapaApiClient(liveConfig.apiUrl, accessToken).forgetDevices();
      setDevicesNote("Done. Every device is asked for a code again.");
    } catch {
      setDevicesNote("That did not work. Try again.");
    }
  }

  async function handleInvite(e: FormEvent) {
    e.preventDefault();
    const email = inviteEmail.trim().toLowerCase();
    if (!email) return;
    const role = shownInviteRole;
    if (liveConfig) {
      if (!accessToken || !activeOrgId) {
        setAuthStatusNote("Sign in to invite a person.");
        return;
      }
      const sid = authSessionRef.current;
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.createInvite(activeOrgId, email, role);
        if (authSessionRef.current !== sid) return;
        const link = `${window.location.origin}${res.invitePath}`;
        setInvites((prev) => [{ id: res.invite.id, email: res.invite.email, role: res.invite.role, link, emailSent: res.emailSent === true }, ...prev]);
      } catch (err) {
        if (authSessionRef.current === sid) setAuthStatusNote(memberNote(err, "Couldn't make the invite. Try again."));
        return;
      }
    } else {
      setInvites((prev) => [
        // The demo makes no link: there is no workspace to join.
        { id: `inv-${Date.now()}`, email, role },
        ...prev,
      ]);
    }
    pushAudit("invite.create", email);
    setInviteEmail("");
  }

  async function handleRevokeInvite(id: string) {
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      try {
        await new PapaApiClient(liveConfig.apiUrl, accessToken).revokeInvite(activeOrgId, id);
        if (authSessionRef.current !== sid) return;
      } catch (err) {
        if (authSessionRef.current === sid) setAuthStatusNote(memberNote(err, "Couldn't switch the invite off. Try again."));
        return;
      }
    }
    setInvites((prev) => prev.filter((i) => i.id !== id));
    pushAudit("invite.revoke", "Invite");
  }

  async function handleSetRole(userSub: string, role: MemberRole) {
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      try {
        await new PapaApiClient(liveConfig.apiUrl, accessToken).setMemberRole(activeOrgId, userSub, role);
        if (authSessionRef.current !== sid) return;
      } catch (err) {
        if (authSessionRef.current === sid) setAuthStatusNote(memberNote(err, "Couldn't change the role. Try again."));
        return;
      }
    }
    setMembers((prev) => prev.map((m) => (m.userSub === userSub && m.role !== role ? { ...m, role, allBrands: role !== "client_reviewer", brandIds: [] } : m)));
    if (members.find((m) => m.userSub === userSub)?.isYou) setYourRole(role);
    pushAudit("member.role", ROLE_LABELS[role]);
  }

  async function handleRemoveMember(userSub: string, isYou: boolean) {
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      try {
        await new PapaApiClient(liveConfig.apiUrl, accessToken).removeMember(activeOrgId, userSub);
        if (authSessionRef.current !== sid) return;
      } catch (err) {
        if (authSessionRef.current === sid) setAuthStatusNote(memberNote(err, "Couldn't remove the person. Try again."));
        return;
      }
      // After you leave, nothing in this workspace is yours to see. Load again from the start.
      if (isYou) {
        window.location.assign("/");
        return;
      }
    }
    // The server switches off the open invites for this person. Their links no longer work, so do not offer them.
    const removedEmail = members.find((m) => m.userSub === userSub)?.email.toLowerCase();
    if (removedEmail) setInvites((prev) => prev.filter((i) => i.email.toLowerCase() !== removedEmail));
    setMembers((prev) => prev.filter((m) => m.userSub !== userSub));
    pushAudit("member.remove", "Person");
  }

  /** Copies a review link. A link listed without its address is asked for again first (it is kept encrypted). */
  async function handleCopyShare(share: ShareItem) {
    if (share.reviewPath.startsWith("/") || share.reviewPath.startsWith("http")) {
      handleCopy(share.id, share.reviewPath);
      return;
    }
    if (!liveConfig || !accessToken || !activeOrgId) return;
    const sid = authSessionRef.current;
    const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
    const url = api.copyShareLink(activeOrgId, share.id).then((res) => `${window.location.origin}${res.reviewPath}`);
    // Safari copies only inside the tap, so the address is handed to the clipboard as a promise where it can be.
    const copied =
      typeof ClipboardItem !== "undefined" && navigator.clipboard?.write
        ? navigator.clipboard.write([
            new ClipboardItem({ "text/plain": url.then((u) => new Blob([u], { type: "text/plain" })) }),
          ])
        : url.then((u) => {
            if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
            return navigator.clipboard.writeText(u);
          });
    // A link that could not be had is said below; the clipboard's own refusal then adds nothing.
    copied.catch(() => {});
    try {
      const address = await url;
      if (authSessionRef.current !== sid) return;
      // The address stays in view, so it can be copied by hand if the clipboard said no.
      setShares((prev) => prev.map((s) => (s.id === share.id ? { ...s, reviewPath: address } : s)));
    } catch (err) {
      if (authSessionRef.current !== sid) return;
      const code = err instanceof ApiRequestError ? err.code : undefined;
      if (code === "share_inactive" || code === "link_not_kept") {
        // The server will refuse it again, so the Copy button goes.
        setShares((prev) =>
          prev.map((s) =>
            s.id === share.id ? { ...s, copyable: false, reviewPath: "Can't be copied. Make a new link." } : s,
          ),
        );
      }
      setAuthStatusNote(
        code === "share_inactive"
          ? "This link is switched off or has run out. Make a new link."
          : code === "link_not_kept"
            ? "This link was made before links could be copied again. Make a new link."
            : "Couldn't get the link. Try again.",
      );
      return;
    }
    try {
      await copied;
      if (authSessionRef.current !== sid) return;
      setCopiedId(share.id);
      window.setTimeout(() => setCopiedId((curr) => (curr === share.id ? null : curr)), 1600);
    } catch {
      if (authSessionRef.current === sid) setAuthStatusNote("The link is shown. Copy it from there.");
    }
  }

  function handleCopy(id: string, value: string) {
    void navigator.clipboard?.writeText(value);
    setCopiedId(id);
    window.setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1600);
  }

  const lightboxCreative = lightboxCreativeId
    ? creatives.find((item) => item.id === lightboxCreativeId) ?? null
    : null;

  const isLiveConnected = Boolean(liveConfig && accessToken);
  // Signed in, drafts cost money on the workspace's key: the form starts at the smallest number.
  useEffect(() => {
    if (isLiveConnected) setBatchPreset("focused");
  }, [isLiveConnected]);
  // Keys, connected AI and downloads belong to an Owner or an Admin. The API refuses them for anyone else.
  const canAdminister = !isLiveConnected || yourRole === "owner" || yourRole === "admin";
  const selectedBrand = brands.find((b) => b.id === activeBrandId) ?? brands[0] ?? null;
  const brandProducts = selectedBrand ? products.filter((p) => p.brandId === selectedBrand.id) : [];
  const productCampaigns = campaigns.filter(
    (c) => c.status === "active" && c.productId === (brandProducts.find((p) => p.id === batchProductId) ?? brandProducts[0])?.id,
  );
  const brandFacts = selectedBrand ? facts.filter((f) => f.brandId === selectedBrand.id) : [];
  const brandVisualRefs = selectedBrand ? visualRefs.filter((r) => r.brandId === selectedBrand.id) : [];
  const hasVerifiedPackshot = brandVisualRefs.some(
    (r) => r.status === "verified" && r.kind === "product_lock",
  );
  const brandCreatives = creatives.filter(
    (item) => !selectedBrand || !item.brandId || item.brandId === selectedBrand.id,
  );
  // The demo has no images or renders to wait for; signed in, the workspace's own states decide.
  const studioItemOf = (item: CreativeItem): StudioItem => ({
    stage: item.stage,
    productionState: isLiveConnected ? item.productionState : "completed",
    qaStatus: item.qaStatus,
    approvalState: item.approvalState,
    hasImage: !isLiveConnected || item.hasImage !== false,
  });
  const isNeedsDecision = (item: CreativeItem) => waitsForDecision(studioItemOf(item));

  const filteredCreatives = brandCreatives.filter((item) => inStudioFilter(studioItemOf(item), studioFilter));
  // In "All ads", a brief whose drafts are all decided shows as one row until it is opened.
  const doneBriefs = new Map<string, ReturnType<typeof briefCounts>>();
  if (studioFilter === "all") {
    for (const batchId of new Set(brandCreatives.map((c) => c.batchId).filter((b): b is string => Boolean(b)))) {
      const counts = briefCounts(brandCreatives.filter((c) => c.batchId === batchId).map(studioItemOf));
      if (counts.done && !openDoneBriefs.includes(batchId)) doneBriefs.set(batchId, counts);
    }
  }
  const shownCreatives = filteredCreatives.filter((item) => !item.batchId || !doneBriefs.has(item.batchId));
  const isNewItem = (item: CreativeItem) =>
    seenBefore !== null && item.stage === "draft" && Boolean(item.createdAt) && Date.parse(item.createdAt!) > seenBefore;

  // In the open ad, a swipe or an arrow key moves to the next ad in the list.
  const lightboxIndex = shownCreatives.findIndex((item) => item.id === lightboxCreativeId);
  // A decision can remove the open ad from the filtered list. Its last place still says which ads are next to it.
  const lastLightboxIndex = useRef(0);
  if (lightboxIndex >= 0) lastLightboxIndex.current = lightboxIndex;
  const stepLightbox = (step: number) => {
    const from = lightboxIndex >= 0 ? lightboxIndex + step : lastLightboxIndex.current + (step > 0 ? 0 : -1);
    const next = shownCreatives[from];
    if (next) void handleOpenLightbox(next.id);
  };
  const swipeStart = useRef<{ x: number; y: number } | null>(null);

  const pendingDecisionCount = brandCreatives.filter(isNeedsDecision).length;
  // Each draft has its own finals: one for each image of it that was made final. A draft changed after
  // its final has no final of its new image yet.
  const finalsOf = (c: CreativeItem) => creatives.filter((f) => f.stage === "final" && f.sourceDraftId === c.id);
  const hasFinal = (c: CreativeItem) =>
    c.stage === "draft" && finalsOf(c).some((f) => (f.sourceRound ?? 0) === (c.refinementRound ?? 0));
  // A final that a newer final of the same draft has replaced. It stays to look at; Share and downloads take the newer one.
  const isEarlierFinal = (c: CreativeItem) =>
    c.stage === "final" &&
    Boolean(c.sourceDraftId) &&
    creatives.some((f) => f.stage === "final" && f.sourceDraftId === c.sourceDraftId && (f.sourceRound ?? 0) > (c.sourceRound ?? 0));
  // A final whose draft is deleted or now shows another image: it keeps the image it has and is not made again.
  const hasLostItsDraft = (c: CreativeItem) => {
    if (c.stage !== "final" || !c.sourceDraftId) return false;
    const draft = creatives.find((d) => d.id === c.sourceDraftId);
    return !draft || (draft.refinementRound ?? 0) !== (c.sourceRound ?? 0);
  };
  const readyForFinal = brandCreatives.filter((c) => c.stage === "draft" && !hasFinal(c) && canPromoteToFinal(c));
  const shareableFinals = brandCreatives.filter(
    (c) => c.stage === "final" && c.approvalState === "approved" && c.hasImage !== false && !isEarlierFinal(c),
  );
  const finalsReadyCount = shareableFinals.length;
  const firstShareableFinal = shareableFinals[0];
  const hasActiveShare = shares.some((sh) => sh.status === "active");
  const openBrand = (sub: "truth" | "visuals" | "search") => {
    setTab("brands");
    setBrandSubTab(sub);
  };
  // A workspace with no ad yet gets three steps first: the key, a brand, the first drafts. A sample workspace has none.
  const hasFalKey = byok.some((k) => k.provider === "fal");
  const noAssignedBrands = isLiveConnected && !allBrands && !brands.length;
  const starting = isLiveConnected && allBrands && loaded.ads ? firstSteps({ hasKey: canAdminister && loaded.keys ? hasFalKey : null, brands: brands.length, ads: creatives.length }) : null;
  const nextFirstStep = starting?.find((st) => !st.done);
  const setupSteps = [
    { label: "Add a product", done: brandProducts.length > 0, go: () => openBrand("truth") },
    { label: "Add a product photo", done: hasVerifiedPackshot, go: () => openBrand("visuals") },
    { label: "Add a fact with its source", done: brandFacts.some((f) => f.verified), optional: true, go: () => openBrand("truth") },
    // Only an Owner or an Admin can read or save keys. A Member cannot tell if the key is there, so the step is not theirs.
    // While the first steps show, the key is the first of them and is not said twice.
    ...(isLiveConnected && canAdminister && !starting
      ? [{ label: "Add your fal.ai key", done: hasFalKey, go: () => setTab("settings") }]
      : []),
  ];
  const nextSetupStep = setupSteps.find((st) => !st.done && !("optional" in st));
  // No brief before the set-up is done, and the key is part of it even when it is not in the brand's list.
  const setupOpen = Boolean(nextSetupStep) || nextFirstStep?.id === "key";
  const firstToReview = brandCreatives.find(isNeedsDecision);
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const nextStep: { title: string; body: string; action: string; go: () => void } = nextFirstStep?.id === "key"
    ? { title: "Add your fal.ai key", body: "Papa. needs it to make images. You pay fal.ai directly.", action: "Add your key", go: () => setTab("settings") }
    : !selectedBrand
    ? { title: "Add your first brand", body: "Everything in Papa. starts from a brand and its products.", action: "Add a brand", go: () => openBrand("truth") }
    : nextSetupStep
      ? {
          title: `Finish setting up ${selectedBrand.name}`,
          body: `${setupSteps.filter((st) => st.done).length} of ${setupSteps.length} done. Next: ${nextSetupStep.label.toLowerCase()}.`,
          action: nextSetupStep.label,
          go: nextSetupStep.go,
        }
      : firstToReview
        ? {
            title: `${plural(pendingDecisionCount, "draft needs", "drafts need")} your review`,
            body: "Approve each one, or ask for changes. The next draft opens by itself.",
            action: "Start review",
            go: () => void handleOpenLightbox(firstToReview.id),
          }
        : readyForFinal[0]
          ? {
              title: `${plural(readyForFinal.length, "approved draft is", "approved drafts are")} ready to make final`,
              body: "A final is the approved draft, kept as the file you hand over.",
              action: "Make the final",
              go: () => void handleOpenLightbox(readyForFinal[0]!.id),
            }
          : finalsReadyCount > 0 && !hasActiveShare
            ? {
                title: `Send ${plural(finalsReadyCount, "final", "finals")} to your client`,
                body: "Make a review link. Your client approves without signing in.",
                action: "Make a review link",
                go: () => {
                  if (firstShareableFinal?.batchId) setSelectedBatchId(firstShareableFinal.batchId);
                  setTab("shares");
                },
              }
            : {
                title: "Start a new brief",
                body: creatives.length > 0 ? "All caught up. Pick a product and a kind of ad." : "Pick a product and a kind of ad. Drafts appear here.",
                action: "New brief",
                go: () => setShowNewDraft(true),
              };

  async function decide(id: string, approvalState: ApprovalState, ask?: { kinds: ChangeCategory[]; note: string }) {
    // One decision at a time: a second tap on Send must not save the same points twice.
    if (askInFlight.current) return;
    if (ask && ask.kinds.length === 0 && !ask.note.trim()) return;
    askInFlight.current = true;
    setAskBusy(true);
    let saved = false;
    try {
      saved = await handleSetApproval(id, approvalState, ask);
    } finally {
      askInFlight.current = false;
      setAskBusy(false);
    }
    if (!saved) return;
    closeAsk();
    const next = brandCreatives.find((c) => c.id !== id && isNeedsDecision(c));
    if (next) void handleOpenLightbox(next.id);
    else setLightboxCreativeId(null);
  }

  /** One tap rejects: the reasons and Undo follow, and both may be skipped. */
  async function rejectDraft(id: string) {
    if (askInFlight.current) return;
    askInFlight.current = true;
    setAskBusy(true);
    let saved = false;
    try {
      saved = await handleSetApproval(id, "rejected");
    } finally {
      askInFlight.current = false;
      setAskBusy(false);
    }
    setConfirmRejectFor(null);
    if (saved) setJustRejected({ id, kinds: [], undo: true });
  }

  /** Save the reasons, if any were picked, then go to the next draft that waits for a decision. */
  async function finishReject(id: string, kinds: RejectKind[]) {
    if (askInFlight.current) return;
    if (kinds.length) {
      askInFlight.current = true;
      setAskBusy(true);
      let saved = false;
      try {
        saved = await handleSetApproval(id, "rejected", undefined, kinds);
      } finally {
        askInFlight.current = false;
        setAskBusy(false);
      }
      if (!saved) return;
    }
    setJustRejected(null);
    const next = brandCreatives.find((c) => c.id !== id && isNeedsDecision(c));
    if (next) void handleOpenLightbox(next.id);
    else setLightboxCreativeId(null);
  }

  /** Undo a rejection, or move a rejected draft back to review later. */
  async function moveBackToReview(id: string) {
    if (askInFlight.current) return;
    askInFlight.current = true;
    setAskBusy(true);
    let saved = false;
    try {
      saved = await handleSetApproval(id, "pending");
    } finally {
      askInFlight.current = false;
      setAskBusy(false);
    }
    if (saved) setJustRejected(null);
  }

  // The screen waits while the workspace loads (a first workspace is made by then), so no sample data shows before it.
  if (connectRequest && liveConfig && !(accessToken && (needsMfa || needsCodes))) {
    return (
      <ConnectApp
        config={liveConfig}
        accessToken={accessToken}
        orgId={activeOrgId}
        request={connectRequest}
        onSignIn={() => void startCognitoPkceLogin(liveConfig)}
        onLeave={() => {
          forgetConnectRequest();
          setConnectRequest(null);
        }}
      />
    );
  }

  if ((needsMfa || needsCodes) && liveConfig && accessToken) {
    return (
      <MfaSetup
        accessToken={accessToken}
        codesOnly={!needsMfa}
        makeCodes={makeRecoveryCodes}
        sendInboxCode={sendInboxCode}
        // The token in this tab stays good, so a reload opens the workspace.
        onDone={() => window.location.reload()}
        onSignInAgain={() => void startCognitoPkceLogin(liveConfig, { forSignInSettings: true })}
        onNotNow={
          needsMfa
            ? () => {
                clearMfaSetupAsked();
                setNeedsMfa(false);
              }
            : undefined
        }
        onSignOut={() => {
          clearStoredAccessToken();
          clearMfaSetupAsked();
          endCognitoSession(liveConfig);
        }}
      />
    );
  }

  const account = liveConfig && accessToken && !firstLoad && (
    <AccountSettings config={liveConfig} accessToken={accessToken} email={accountEmail ?? members.find((m) => m.isYou)?.email}
      initialAction={accountAction} onResume={() => setAccountAction(null)} onSignOut={handleSignOut}
      onEmail={(email) => {
        setAccountEmail(email);
        setMembers((people) => people.map((m) => m.isYou ? { ...m, email } : m));
      }} />
  );

  const workspacePicker = accessToken && activeOrgId && workspaces.length > 1 && (
    <div className="order-2 flex w-full min-w-0 items-center gap-2 text-[13px] xl:order-none xl:w-80">
      <label htmlFor="active-workspace" className="centred-label">Workspace</label>
      <Dropdown
        dark
        id="active-workspace"
        ariaLabel="Workspace"
        value={activeOrgId}
        onChange={switchWorkspace}
        options={workspaces.map((org) => ({ value: org.id, label: org.name }))}
        triggerClassName="min-h-11 rounded-full"
        showFullOptions
      />
    </div>
  );

  if (firstLoad) return <main className="p-6" role="status">Loading workspace…</main>;

  if (!accessToken && !window.location.pathname.startsWith("/auth/callback")) {
    return (
      <DemoWorkspace
        marketingSiteUrl={SITE_URL}
        authStatusNote={authStatusNote}
        onDismissAuthStatusNote={() => setAuthStatusNote(null)}
        onSignIn={liveConfig ? () => void startCognitoPkceLogin(liveConfig) : undefined}
      />
    );
  }

  if (liveConfig && accessToken && activeOrgId && yourRole === "client_reviewer") {
    return (
      <ClientReview key={activeOrgId} orgId={activeOrgId} apiUrl={liveConfig.apiUrl} accessToken={accessToken}
        workspacePicker={workspacePicker} account={account} openAccount={Boolean(accountAction)} onSignOut={handleSignOut} />
    );
  }

  if (liveConfig && accessToken && activeOrgId && noPlan) {
    return (
      <StartPlan
        account={account}
        config={liveConfig}
        accessToken={accessToken}
        orgId={activeOrgId}
        isOwner={noPlan.isOwner}
        trial={noPlan.trial}
        others={workspaces.filter((org) => org.id !== activeOrgId)}
        onOpen={switchWorkspace}
        onSignOut={() => {
          clearStoredAccessToken();
          clearMfaSetupAsked();
          endCognitoSession(liveConfig);
        }}
      />
    );
  }

  if (liveConfig && accessToken && !activeOrgId && closedOrgs.length > 0) {
    return (
      <ClosedWorkspace
        account={account}
        orgs={closedOrgs}
        onRestore={handleRestoreWorkspace}
        onRemove={handleRemoveWorkspace}
        onStartNew={handleStartNewWorkspace}
        onSignOut={() => {
          clearStoredAccessToken();
          clearMfaSetupAsked();
          endCognitoSession(liveConfig);
        }}
      />
    );
  }

  return (
    <div className="min-h-screen bg-[#0B0C0B] text-foreground flex flex-col">
      <a
        href="#workspace-main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-[#1F7A7E] focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white"
      >
        Skip to workspace
      </a>

      {/* Studio Top Bar */}
      <header className="sticky top-0 z-30 bg-[#0B0C0B] text-[#FBFAF7]">
        <div className="relative mx-auto flex min-h-16 max-w-[1320px] flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 sm:px-8">
          <div className="flex min-w-0 flex-1 basis-0 items-center gap-3 md:flex-none md:basis-auto">
            {/* Signed out on a live site, the logo goes home to the site, as a visitor expects. Signed in, or in the
                local demo, it stays in the workspace. */}
            <a
              href={liveConfig && !accessToken ? SITE_URL : "/"}
              aria-label={liveConfig && !accessToken ? "Papa. home" : "Papa. Studio"}
              onClick={(e) => {
                // A click with a key held or another mouse button is the browser's: a new tab, a new window.
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                if (liveConfig && !accessToken) return;
                e.preventDefault();
                setTab("studio");
              }}
              className="inline-flex h-11 shrink-0 items-center"
            >
              <Logo className="h-5 w-auto" dot="#85CED1" />
            </a>

            {brands.length > 0 && (
              <Dropdown
                dark
                ariaLabel="Active brand"
                showFullOptions
                value={selectedBrand?.id ?? ""}
                onChange={(v) => {
                  setActiveBrandId(v);
                  setProductBrandId(v);
                  setFactBrandId(v);
                }}
                options={brands.map((b) => ({ value: b.id, label: b.name }))}
                className="max-w-[170px]"
                triggerClassName="rounded-full"
              />
            )}
          </div>

          {workspacePicker}

          <nav
            className={`order-3 flex w-full items-center justify-between rounded-full bg-[rgba(38,38,35,0.8)] p-1 ${
              workspaces.length > 1
                ? "lg:order-none lg:w-auto lg:justify-start"
                : "md:absolute md:left-1/2 md:order-none md:w-auto md:-translate-x-1/2 md:justify-start"
            }`}
            aria-label="Workspace sections"
          >
            {(
              [
                ["studio", "Studio"],
                ["brands", "Brands"],
                ["shares", "Share"],
                ["settings", "Settings"],
              ] as const
            ).map(([id, label]) => {
              const active = tab === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => setTab(id)}
                  className={`inline-flex h-8 min-w-0 flex-1 items-center justify-center rounded-full px-2 text-[14px] min-[360px]:px-4 transition-colors focus-visible:outline-white md:flex-none ${
                    active ? "bg-[#FBFAF7] text-[#191B19]" : "text-[#FBFAF7]/60 hover:text-[#FBFAF7]"
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </nav>

          <div className="flex shrink-0 items-center gap-3">
            {/* On a phone the Sign in or Sign out button already says which it is. */}
            <span className="hidden items-center gap-1.5 text-[13px] text-[#FBFAF7]/60 min-[480px]:inline-flex">
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${isLiveConnected ? "bg-[#4ADE80]" : "bg-[#FBFAF7]/50"}`}
              />
              {isLiveConnected ? "Live" : "Demo"}
            </span>

            {liveConfig && !accessToken && (
              <button
                type="button"
                onClick={() => void startCognitoPkceLogin(liveConfig)}
                className="inline-flex h-9 items-center rounded-[10px] bg-[#FBFAF7] px-3.5 text-[14px] font-medium text-[#191B19] transition-colors hover:bg-white focus-visible:outline-white"
              >
                <span className="centred-label">Sign in</span>
              </button>
            )}
            {liveConfig && accessToken && (
              <button
                type="button"
                onClick={handleSignOut}
                className="inline-flex h-9 items-center rounded-[10px] border border-white/15 px-3.5 text-[14px] text-[#FBFAF7] transition-colors hover:border-white/40 focus-visible:outline-white"
              >
                <span className="centred-label">Sign out</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main Canvas */}
      <div className="flex flex-1 flex-col rounded-t-[28px] bg-background">
      <main id="workspace-main" className="mx-auto w-full max-w-[1320px] flex-1 px-4 py-10 sm:px-8 sm:py-14">
        {isOffline && (
          <div className="mb-6" role="alert">
            <Banner status="error">
              <BannerTitle className="inline-flex items-center gap-1.5">
                <WifiOff className="h-3.5 w-3.5" /> You're offline
              </BannerTitle>
              <BannerDescription>
                Changes won't save until you're back online.
              </BannerDescription>
            </Banner>
          </div>
        )}

        {authStatusNote && (
          <div className="mb-6" role="status">
            <Banner status="warning" onDismiss={() => setAuthStatusNote(null)}>
              <BannerTitle>Heads up</BannerTitle>
              <BannerDescription>{authStatusNote}</BannerDescription>
            </Banner>
          </div>
        )}

        {/* STUDIO TAB */}
        {noAssignedBrands && tab !== "settings" && (
          <section role="status" className="space-y-3 py-16 text-center">
            <h1 className="text-[28px] font-medium">{allBrands === null ? "Could not load brands" : "No brands assigned"}</h1>
            <p>{allBrands === null ? "Reload the page to try again." : "Ask an Owner or Admin to choose your brands in People."}</p>
          </section>
        )}
        {!noAssignedBrands && tab === "studio" && (
          <section aria-label="Creative Studio" className="space-y-6">
            {/* Next step: the one thing to do now */}
            <div className="flex flex-col gap-6 pb-2 lg:flex-row lg:items-end lg:justify-between">
              <div className="min-w-0 space-y-2">
                <p className="text-[14px] text-muted-foreground">
                  {nextFirstStep?.id === "key" || !selectedBrand ? "Next step" : `${selectedBrand.name} · Next step`}
                </p>
                <h1 dir="auto" className="break-words text-[28px] font-medium leading-[1.05] tracking-[-0.04em] text-foreground sm:text-[40px]">
                  {nextStep.title}
                </h1>
                <p className="text-[17px] text-muted-foreground">{nextStep.body}</p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {isLiveConnected && (
                  <Button variant="ghost" size="default" leadingIcon={RefreshCw} onClick={() => void refreshLiveCreatives()}>
                    Refresh
                  </Button>
                )}
                {nextStep.action !== "New brief" && !setupOpen && (
                  <Button variant="secondary" size="default" leadingIcon={Plus} onClick={() => setShowNewDraft(true)}>
                    New brief
                  </Button>
                )}
                <Button variant="primary" size="default" trailingIcon={ArrowRight} onClick={nextStep.go}>
                  {nextStep.action}
                </Button>
              </div>
            </div>

            {starting && nextFirstStep && (
              <ol aria-label="First steps" className="grid gap-2 sm:grid-cols-3">
                {starting.map((st, i) => {
                  const isNext = st === nextFirstStep;
                  return (
                    <li
                      key={st.id}
                      aria-current={isNext ? "step" : undefined}
                      className={`flex min-h-14 items-center gap-3 rounded-2xl px-4 text-[14px] ${isNext ? "bg-foreground text-background" : "bg-secondary text-foreground"}`}
                    >
                      <span
                        aria-hidden="true"
                        className={`flex size-6 shrink-0 items-center justify-center rounded-full text-[12px] font-medium ${
                          st.done ? "bg-[#1F7A7E] text-white" : isNext ? "bg-background text-foreground" : "bg-card text-muted-foreground"
                        }`}
                      >
                        {st.done ? <Check className="size-3.5" /> : <span className="centred-label centred-figure">{i + 1}</span>}
                      </span>
                      <span className="min-w-0 flex-1">{st.label}</span>
                      <span className="sr-only">{st.done ? "Done" : isNext ? "Next" : "To do"}</span>
                    </li>
                  );
                })}
              </ol>
            )}

            {selectedBrand && nextSetupStep && nextFirstStep?.id !== "key" && (
              <ol aria-label="Setup" className={`grid gap-2 sm:grid-cols-2 ${setupSteps.length === 3 ? "lg:grid-cols-3" : "lg:grid-cols-4"}`}>
                {setupSteps.map((st, i) => {
                  const isNext = st === nextSetupStep;
                  return (
                    <li key={st.label}>
                      <button
                        type="button"
                        onClick={st.go}
                        className={`flex min-h-14 w-full items-center gap-3 rounded-2xl px-4 text-left text-[14px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1F7A7E] ${
                          isNext ? "bg-foreground text-background" : "bg-secondary text-foreground hover:bg-accent"
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`flex size-6 shrink-0 items-center justify-center rounded-full text-[12px] font-medium ${
                            st.done ? "bg-[#1F7A7E] text-white" : isNext ? "bg-background text-foreground" : "bg-card text-muted-foreground"
                          }`}
                        >
                          {st.done ? <Check className="size-3.5" /> : <span className="centred-label centred-figure">{i + 1}</span>}
                        </span>
                        <span className="min-w-0 flex-1">{st.label}</span>
                        <span className="sr-only">{st.done ? "Done" : isNext ? "Next" : "To do"}</span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            )}

            {/* Stages: overview first, then filter */}
            {brandCreatives.length > 0 && <div role="group" aria-label="Show ads by stage" className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
              {(
                [
                  ["ready", "To review"],
                  ["approved", "Approved"],
                  ["finals", "Finals"],
                  ["rejected", "Rejected"],
                  ["failed", "Failed check"],
                  ["all", "All ads"],
                ] as const
              ).map(([id, label]) => {
                const count = brandCreatives.filter((c) => inStudioFilter(studioItemOf(c), id)).length;
                const on = studioFilter === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setStudioFilter(id)}
                    aria-pressed={on}
                    className={`flex min-h-[72px] flex-col justify-between rounded-2xl px-4 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1F7A7E] ${
                      on ? "bg-card shadow-[0_0_0_1.5px_#191B19]" : "bg-secondary hover:bg-accent"
                    }`}
                  >
                    <span className="text-[13px] text-muted-foreground">{label}</span>
                    <span className="text-[24px] font-medium leading-none tracking-[-0.03em] tabular-nums text-foreground">{count}</span>
                  </button>
                );
              })}
            </div>}

            {/* 4:5 Creative Contact Sheet (Max 2 elements per card footer: title + 1 status badge) */}
            {filteredCreatives.length === 0 ? (
              <div className="rounded-[20px] bg-secondary px-6 py-24 text-center">
                <p className="text-[15px] font-medium text-foreground">
                  {brandCreatives.length === 0 ? "No ads yet" : studioFilter === "ready" ? "Nothing waits for you" : "No ads at this stage"}
                </p>
                <p className="mt-1 text-[13px] text-muted-foreground">
                  {brandCreatives.length === 0 ? (setupOpen ? "Finish the setup above, then start a brief." : "Start a brief to make your first drafts.") : studioFilter === "ready" ? "Nothing needs a decision right now." : "Pick another stage above."}
                </p>
                {!setupOpen && brandCreatives.length > 0 && (
                  <div className="mt-5 flex justify-center">
                    <Button variant="secondary" size="default" onClick={() => setStudioFilter("all")}>
                      Show all ads
                    </Button>
                  </div>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {[...doneBriefs].map(([batchId, counts]) => {
                  const title = brandCreatives.find((c) => c.batchId === batchId)?.title ?? "Brief";
                  const parts = [
                    counts.approved ? `${counts.approved} approved` : "",
                    counts.changesRequested ? `${counts.changesRequested} changes asked` : "",
                    counts.rejected ? `${counts.rejected} rejected` : "",
                  ].filter(Boolean);
                  return (
                    <button
                      key={`done-${batchId}`}
                      type="button"
                      aria-expanded={false}
                      onClick={() => setOpenDoneBriefs((prev) => [...prev, batchId])}
                      className="col-span-full flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-[20px] bg-secondary px-5 py-3 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1F7A7E]"
                    >
                      <span className="min-w-0">
                        <span dir="auto" className="block truncate text-[14px] font-medium text-foreground">{title}</span>
                        <span className="block text-[12px] text-muted-foreground">Done: {parts.join(", ")}</span>
                      </span>
                      <span className="shrink-0 text-[13px] text-muted-foreground">Show</span>
                    </button>
                  );
                })}
                {shownCreatives.map((item) => {
                  // A draft the workspace says has no image shows none, even if an older link is still held.
                  const previewUrl =
                    !brokenMedia[item.id] && item.hasImage !== false ? mediaUrls[item.id] : undefined;
                  const noImage = isLiveConnected && item.hasImage === false;
                  const copying = item.stage === "final" && isMakingImage(item.productionState);
                  // A person's no comes first: a rejected draft says so, with or without an image.
                  const statusInfo =
                    item.stage === "draft" && item.approvalState === "rejected"
                      ? { label: "Rejected", color: "gray" as const }
                      : copying
                      ? { label: "Copying", color: "blue" as const }
                      : noImage && item.qaStatus !== "fail"
                      ? { label: item.spare ? "Spare" : "No image", color: "gray" as const }
                      : item.stage === "final"
                      ? isEarlierFinal(item)
                        ? { label: "Earlier final", color: "amber" as const }
                        : { label: "Final ready", color: "green" as const }
                      : item.qaStatus === "fail"
                        ? { label: "Failed check", color: "red" as const }
                        : item.approvalState === "approved"
                          ? { label: "Approved", color: "blue" as const }
                          : item.approvalState === "changes_requested"
                            ? { label: "Changes asked", color: "amber" as const }
                            : { label: "To review", color: "amber" as const };
                  return (
                    <article
                      key={item.id}
                      className="group flex min-w-0 flex-col rounded-[20px] bg-secondary p-2 transition-colors duration-150 hover:bg-accent"
                    >
                      <button
                        type="button"
                        aria-label={`Open ${item.title}${item.variantLabel ? `, ${item.variantLabel}` : ""} (${TREATMENT_LABEL[item.treatment]})`}
                        onClick={() => void handleOpenLightbox(item.id)}
                        className="relative aspect-[4/5] w-full overflow-hidden rounded-[14px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1F7A7E]"
                      >
                        {previewUrl ? (
                          <img
                            src={previewUrl}
                            alt={item.title}
                            onError={() => handleMediaError(item.id, previewUrl)}
                            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
                          />
                        ) : isLiveConnected ? (
                          <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[#0B0C0B] p-6 text-center text-[#F5F3EE]">
                            <span className="rounded-full bg-white/10 px-2.5 py-0.5 text-[10px] font-medium uppercase tracking-[0.08em]">
                              {TREATMENT_LABEL[item.treatment]} · {item.stage}
                            </span>
                            <p className="text-[14px] font-medium">
                              {copying
                                ? "Copying the file"
                                : item.hasImage
                                ? brokenMedia[item.id]
                                  ? "Image did not load"
                                  : "Loading image"
                                : item.spare
                                  ? "Spare draft"
                                  : "No image yet"}
                            </p>
                            <p className="text-[12px] text-[#B5B2AA]">
                              {copying
                                ? "Tap Refresh to check."
                                : item.hasImage
                                ? brokenMedia[item.id]
                                  ? "Open it to try again."
                                  : "One moment."
                                : item.spare
                                  ? "Made only if draft 1 has a fault. Open it to make it now."
                                  : "Open it to make the image."}
                            </p>
                          </div>
                        ) : (
                          <SyntheticAdPreview
                            id={item.id}
                            brand={selectedBrand?.name ?? "Kopi Lab"}
                            productName={item.productName}
                            title={item.title}
                            subtitle={item.subtitle}
                            treatment={item.treatment}
                            directionIndex={item.directionIndex}
                            compact={true}
                          />
                        )}
                      </button>

                      <div className="flex items-start justify-between gap-3 px-2.5 pb-2 pt-3.5 min-w-0">
                        <div className="min-w-0">
                          <h3
                            dir="auto"
                            className="line-clamp-2 break-words [overflow-wrap:anywhere] text-[14px] font-medium leading-snug tracking-[-0.01em] text-foreground"
                          >
                            {item.title}
                          </h3>
                          {(item.variantLabel || isNewItem(item)) && (
                            <p className="mt-0.5 text-[12px] text-muted-foreground">
                              {item.variantLabel}
                              {isNewItem(item) && (
                                <span className="font-medium text-[#1F7A7E]">{item.variantLabel ? " · New" : "New"}</span>
                              )}
                            </p>
                          )}
                        </div>
                        <Badge
                          variant="dot"
                          size="compact"
                          color={statusInfo.color}
                          className="shrink-0"
                        >
                          {statusInfo.label}
                        </Badge>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}

            {audits.length > 0 && renderActivity(false)}
            {/* Quick Create Brief Modal (Radix Dialog) */}
            <Dialog open={showNewDraft} onOpenChange={setShowNewDraft}>
              <DialogContent className="max-h-[90dvh] max-w-lg overflow-y-auto bg-card p-6">
                <DialogHeader>
                  <DialogTitle className="text-lg font-medium tracking-[-0.02em]">
                    New brief
                  </DialogTitle>
                  <DialogDescription className="text-[13px] text-muted-foreground">
                    For {selectedBrand?.name ?? "your brand"}.
                  </DialogDescription>
                </DialogHeader>

                {authStatusNote && (
                  <div className="mt-3" role="alert">
                    <Banner status="warning" onDismiss={() => setAuthStatusNote(null)}>
                      <BannerDescription>{authStatusNote}</BannerDescription>
                    </Banner>
                  </div>
                )}

                <form onSubmit={(e) => void handleCreateCreative(e)} onChange={() => setCopyBlocked(false)} className="mt-4 min-w-0 space-y-4">
                  <div className="space-y-1.5">
                    <Label htmlFor="batch-title">
                      {batchTreatment === "headline" ? "Headline for idea 1" : "Brief name"}
                    </Label>
                    <Input
                      id="batch-title"
                      className="max-sm:min-h-11"
                      dir="auto"
                      value={batchTitle}
                      minLength={2}
                      maxLength={batchTreatment === "headline" ? 120 : undefined}
                      onChange={(e) => setBatchTitle(e.target.value)}
                      placeholder={batchTreatment === "headline" ? "Steeped 18 hours. Never bitter." : "Cold brew, summer"}
                      required
                    />
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="batch-treatment">Kind of ad</Label>
                      <Dropdown
                        id="batch-treatment"
                        value={batchTreatment}
                        onChange={(v) => setBatchTreatment(v as Treatment)}
                        options={[
                          { value: "wild", label: "Image only" },
                          { value: "headline", label: "Image with headline" },
                        ]}
                      />
                    </div>

                    {isLiveConnected && (
                      <div className="space-y-1.5">
                        <Label htmlFor="batch-look">Look</Label>
                        <Dropdown
                          id="batch-look"
                          value={batchLook}
                          onChange={(v) => setBatchLook(v as Look)}
                          options={LOOK_OPTIONS.map(([value, label]) => ({ value, label }))}
                        />
                      </div>
                    )}

                    <div className="space-y-1.5">
                      <Label htmlFor="batch-preset">Drafts</Label>
                      <Dropdown
                        id="batch-preset"
                        value={batchPreset}
                        onChange={(v) => setBatchPreset(v as "focused" | "standard" | "expanded")}
                        options={
                          isLiveConnected
                            ? [
                                { value: "focused", label: "2" },
                                { value: "standard", label: "6" },
                                { value: "expanded", label: "10" },
                              ]
                            : [
                                { value: "focused", label: "2 (1 idea)" },
                                { value: "standard", label: "6 (3 ideas)" },
                                { value: "expanded", label: "10 (5 ideas)" },
                              ]
                        }
                      />
                    </div>
                  </div>

                  {isLiveConnected && (
                    <>
                      <p className="text-[12px] text-muted-foreground" data-testid="draft-cost">
                        {DRAFT_COUNT[batchPreset]} drafts cost about US${(DRAFT_COUNT[batchPreset] * DRAFT_COST_USD).toFixed(2)} on
                        your fal.ai key. The draft you approve is the final file.
                      </p>
                      <div className="space-y-1.5">
                        <Label htmlFor="batch-scene">Scene (optional)</Label>
                        <Textarea
                          id="batch-scene"
                          dir="auto"
                          rows={2}
                          value={batchScene}
                          onChange={(e) => setBatchScene(e.target.value)}
                          maxLength={2000}
                          placeholder="On a wet stone ledge at sunrise, one lemon slice beside it"
                        />
                      </div>
                    </>
                  )}

                  <div className="space-y-1.5">
                    <Label htmlFor="batch-product">Product</Label>
                    <Dropdown
                      id="batch-product"
                      value={brandProducts.length === 0 ? "" : batchProductId}
                      onChange={setBatchProductId}
                      options={
                        brandProducts.length === 0
                          ? [{ value: "", label: "Add a product in Brands first" }]
                          : brandProducts.map((p) => ({ value: p.id, label: p.name }))
                      }
                    />
                  </div>

                  {isLiveConnected && (
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5 sm:col-span-2">
                        <Label htmlFor="batch-campaign">Campaign</Label>
                        <Dropdown
                          id="batch-campaign"
                          value={productCampaigns.some((c) => c.id === batchCampaign) || batchCampaign === NEW_CAMPAIGN ? batchCampaign : ""}
                          onChange={setBatchCampaign}
                          options={[
                            { value: "", label: "No campaign" },
                            ...productCampaigns.map((c) => ({ value: c.id, label: `${c.name} (${marketLabel(c.targetMarket)})` })),
                            { value: NEW_CAMPAIGN, label: "New campaign" },
                          ]}
                        />
                      </div>
                      {batchCampaign === NEW_CAMPAIGN && (
                        <>
                          <div className="space-y-1.5">
                            <Label htmlFor="campaign-name">Campaign name</Label>
                            <Input
                              id="campaign-name"
                              dir="auto"
                              value={campaignName}
                              onChange={(e) => setCampaignName(e.target.value)}
                              placeholder="Summer launch"
                              maxLength={140}
                              required
                            />
                          </div>
                          <div className="space-y-1.5">
                            <Label htmlFor="campaign-market">Where the ads run</Label>
                            <Dropdown
                              id="campaign-market"
                              value={campaignMarket}
                              onChange={(v) => setCampaignMarket(v as TargetMarket)}
                              options={MARKET_OPTIONS.map(([value, label]) => ({ value, label }))}
                            />
                          </div>
                        </>
                      )}
                    </div>
                  )}

                  {batchTreatment === "headline" && Array.from({ length: DRAFT_COUNT[batchPreset] / DRAFTS_PER_IDEA }, (_, index) => (
                    <IdeaCopy
                      key={index}
                      number={index + 1}
                      headline={batchTitle}
                      colour={selectedBrand?.accentColour}
                      value={ideaWords[index] ?? {}}
                      onChange={(words) => setIdeaWords((prev) => {
                        const next = [...prev];
                        next[index] = words;
                        return next;
                      })}
                    />
                  ))}

                  {copyWarning}
                  <div className="flex items-center justify-end gap-2 border-t border-border pt-4">
                    <Button
                      type="button"
                      variant="ghost"
                      size="default"
                      onClick={() => setShowNewDraft(false)}
                    >
                      Cancel
                    </Button>
                    <Button type="submit" variant="primary" size="default">
                      Make drafts
                    </Button>
                  </div>
                </form>
              </DialogContent>
            </Dialog>
          </section>
        )}

        {/* BRANDS TAB */}
        {!noAssignedBrands && tab === "brands" && (
          <section aria-label="Brand, products and facts" className="space-y-6">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <p className="text-[14px] text-muted-foreground">
                  Brand
                </p>
                <h1 className="mt-1 text-[28px] font-medium leading-[1.05] tracking-[-0.04em] sm:text-[40px]">
                  {selectedBrand ? selectedBrand.name : "Brands"}
                </h1>
              </div>
              {selectedBrand && (
                <p className="text-[13px] text-muted-foreground">
                  {brandProducts.length} {brandProducts.length === 1 ? "product" : "products"} · {brandFacts.filter((f) => f.verified).length} verified {brandFacts.filter((f) => f.verified).length === 1 ? "fact" : "facts"} · {brandVisualRefs.filter((r) => r.status === "verified").length} verified {brandVisualRefs.filter((r) => r.status === "verified").length === 1 ? "photo" : "photos"}
                </p>
              )}
            </div>

            {/* Production Readiness Gate (Blueprint Sec 5.2) */}
            {selectedBrand && (
              <div className="rounded-[20px] bg-secondary p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[13px] font-medium text-foreground">
                    Ready to make ads?
                  </p>
                  <div className="flex items-center gap-2">
                  <Badge
                    variant="solid"
                    size="compact"
                    color={
                      brandProducts.length > 0 && hasVerifiedPackshot
                        ? "green"
                        : "amber"
                    }
                  >
                    {brandProducts.length > 0 && hasVerifiedPackshot
                      ? "Ready"
                      : "Not yet"}
                  </Badge>
                  {brandProducts.length > 0 && hasVerifiedPackshot && (
                    <Button
                      variant="primary"
                      size="compact"
                      trailingIcon={ArrowRight}
                      onClick={() => {
                        setTab("studio");
                        setShowNewDraft(true);
                      }}
                    >
                      Start a brief
                    </Button>
                  )}
                  </div>
                </div>
                <div className="mt-3 grid gap-2 sm:grid-cols-3 text-[12px]">
                  {(
                    [
                      ["A product", brandProducts.length > 0, "truth"],
                      ["A product photo", hasVerifiedPackshot, "visuals"],
                      ["A sourced fact (optional)", brandFacts.some((f) => f.verified), "truth"],
                    ] as const
                  ).map(([label, ok, sub]) => (
                    <button
                      key={label}
                      type="button"
                      onClick={() => {
                        setBrandSubTab(sub);
                        document.getElementById("brand-detail")?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
                      }}
                      className="flex min-h-11 items-center gap-2 rounded-xl bg-card px-3 py-2 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1F7A7E]"
                    >
                      <CheckCircle2
                        aria-hidden="true"
                        className={`h-3.5 w-3.5 shrink-0 ${ok ? "text-[#16794B]" : "text-muted-foreground/40"}`}
                      />
                      <span className={ok ? "font-medium text-foreground" : "text-muted-foreground"}>
                        {label}
                      </span>
                      <span className="sr-only">{ok ? "Done" : "To do"}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="grid gap-6 lg:grid-cols-12">
              {/* Brand list sidebar */}
              <div className="min-w-0 lg:col-span-4 space-y-4">
                <div className="rounded-[20px] bg-secondary p-4">
                  <h2 className="text-[13px] font-medium text-foreground">Brands</h2>
                  <div className="mt-3 space-y-1">
                    {brands.map((b) => (
                      <button
                        key={b.id}
                        type="button"
                        onClick={() => {
                          setActiveBrandId(b.id);
                          setProductBrandId(b.id);
                          setFactBrandId(b.id);
                        }}
                        className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-[13px] transition-colors ${
                          selectedBrand?.id === b.id
                            ? "bg-foreground text-background font-medium"
                            : "hover:bg-muted text-foreground"
                        }`}
                      >
                        <span>{b.name}</span>
                        <span
                          className={`font-mono text-[11px] ${
                            selectedBrand?.id === b.id ? "text-background/70" : "text-muted-foreground"
                          }`}
                        >
                          /{b.slug}
                        </span>
                      </button>
                    ))}
                  </div>

                  {(!isLiveConnected || allBrands) && (
                    <>
                      <Separator className="my-4" />

                      <form onSubmit={(e) => void handleAddBrand(e)} className="space-y-2.5">
                        <Label htmlFor="new-brand">Add brand</Label>
                        <div className="flex gap-2">
                          <Input
                            id="new-brand"
                            value={brandName}
                            onChange={(e) => setBrandName(e.target.value)}
                            placeholder="Brand name"
                            required
                          />
                          <Button type="submit" variant="primary" size="default">
                            Add
                          </Button>
                        </div>
                      </form>
                    </>
                  )}
                </div>
              </div>

              {/* Active brand detail with Radix Tabs + overflow-safe wrapping */}
              <div id="brand-detail" className="min-w-0 scroll-mt-24 lg:col-span-8 space-y-6">
                {!selectedBrand ? (
                  <div className="rounded-[20px] bg-secondary p-16 text-center text-[13px] text-muted-foreground">
                    Add a brand to get started.
                  </div>
                ) : (
                  <Tabs
                    value={brandSubTab}
                    onValueChange={(v) => setBrandSubTab(v as "truth" | "visuals" | "search")}
                    className="min-w-0 space-y-4"
                  >
                    <TabsList className="w-full flex-wrap justify-start group-data-[orientation=horizontal]/tabs:h-auto">
                      <TabsTrigger value="truth" className="h-11 flex-auto px-3 sm:flex-none">
                        <span className="centred-label">Products and facts</span>
                      </TabsTrigger>
                      <TabsTrigger value="visuals" className="h-11 flex-auto px-3 sm:flex-none">
                        <span className="centred-label">Photos ({brandVisualRefs.length})</span>
                      </TabsTrigger>
                      <TabsTrigger value="search" className="h-11 flex-auto px-3 sm:flex-none">
                        <span className="centred-label">Search</span>
                      </TabsTrigger>
                    </TabsList>

                    <TabsContent value="truth" className="min-w-0 space-y-6">
                      {/* Products */}
                      <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-4">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <h2 className="truncate text-[15px] font-medium">
                              Products
                            </h2>
                            <p className="text-[12px] text-muted-foreground">
                              Every brief starts from one of these.
                            </p>
                          </div>
                          <Badge variant="solid" size="compact" color="gray" className="shrink-0">
                            {brandProducts.length}
                          </Badge>
                        </div>

                        <div className="divide-y divide-border overflow-hidden rounded-2xl bg-card">
                          {brandProducts.length === 0 ? (
                            <p className="p-4 text-[13px] text-muted-foreground">
                              No products yet.
                            </p>
                          ) : (
                            brandProducts.map((p) => (
                              <div
                                key={p.id}
                                className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3.5 py-2.5 text-[13px]"
                              >
                                <span dir="auto" className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] font-medium">
                                  {p.name}
                                </span>
                                {p.productUrl && (
                                  <a
                                    href={p.productUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] text-[#1F7A7E] hover:underline"
                                  >
                                    source <ExternalLink className="h-3 w-3" />
                                  </a>
                                )}
                                {signedInManager && (
                                  <DeleteAsk
                                    key={p.id}
                                    className="basis-full sm:basis-auto"
                                    quiet
                                    label="Delete"
                                    what="Its campaigns, briefs and ads go with it."
                                    onDelete={() => handleDeleteItem("product", p.id)}
                                  />
                                )}
                              </div>
                            ))
                          )}
                        </div>

                        <form onSubmit={(e) => void handleAddProduct(e)} className="flex min-w-0 gap-2">
                          <Input
                            dir="auto"
                            className="min-w-0 flex-1"
                            value={productName}
                            onChange={(e) => setProductName(e.target.value)}
                            placeholder="Product name"
                            required
                          />
                          <Button type="submit" variant="secondary" size="default" leadingIcon={Plus} className="shrink-0">
                            Add
                          </Button>
                        </form>
                      </div>

                      {/* Verified Facts */}
                      <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-4">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <h2 className="text-[17px] font-medium tracking-[-0.01em]">Facts</h2>
                            <p className="text-[12px] text-muted-foreground">
                              Add a link that proves each fact. A fact with no link stays unverified.
                            </p>
                          </div>
                          <Badge variant="solid" size="compact" color="green" className="shrink-0">
                            {brandFacts.filter((f) => f.verified).length} verified
                          </Badge>
                        </div>

                        <div className="divide-y divide-border overflow-hidden rounded-2xl bg-card">
                          {brandFacts.length === 0 ? (
                            <p className="p-4 text-[13px] text-muted-foreground">
                              No facts yet.
                            </p>
                          ) : (
                            brandFacts.map((f) => (
                              <div
                                key={f.id}
                                className="flex min-w-0 flex-col gap-1.5 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between"
                              >
                                <div className="min-w-0 space-y-0.5">
                                  <p dir="auto" className="break-words [overflow-wrap:anywhere] text-[13px] text-foreground">
                                    {f.claim}
                                  </p>
                                  {f.sourceUrl && (
                                    <a
                                      href={f.sourceUrl}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="inline-flex max-w-full items-center gap-1 break-all font-mono text-[11px] text-muted-foreground hover:text-[#1F7A7E]"
                                    >
                                      {f.sourceUrl} <ExternalLink className="h-3 w-3 shrink-0" />
                                    </a>
                                  )}
                                </div>
                                <Badge
                                  variant="dot"
                                  size="compact"
                                  color={f.verified ? "green" : "amber"}
                                  className="w-fit shrink-0"
                                >
                                  {f.verified ? "Verified" : "Unverified"}
                                </Badge>
                              </div>
                            ))
                          )}
                        </div>

                        <form onSubmit={(e) => void handleAddFact(e)} className="grid gap-2.5 sm:grid-cols-12">
                          <div className="min-w-0 sm:col-span-6">
                            <Input
                              dir="auto"
                              value={factClaim}
                              onChange={(e) => setFactClaim(e.target.value)}
                              placeholder="Fact, e.g. 140 kcal per can"
                              required
                            />
                          </div>
                          <div className="min-w-0 sm:col-span-4">
                            <Input
                              value={factUrl}
                              onChange={(e) => setFactUrl(e.target.value)}
                              placeholder="Source link (https://)"
                            />
                          </div>
                          <div className="sm:col-span-2">
                            <Button type="submit" variant="primary" size="default" className="w-full">
                              Save
                            </Button>
                          </div>
                        </form>
                      </div>
                      {signedInManager && (
                        <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-3">
                          <div>
                            <h2 className="text-[17px] font-medium tracking-[-0.01em]">Delete this brand</h2>
                            <p dir="auto" className="text-[12px] text-muted-foreground">
                              {selectedBrand.name} and everything made for it.
                            </p>
                          </div>
                          <DeleteAsk
                            key={selectedBrand.id}
                            label="Delete brand"
                            what="Its products, facts, photos, campaigns, briefs and ads go with it."
                            onDelete={() => handleDeleteItem("brand", selectedBrand.id)}
                          />
                        </div>
                      )}
                    </TabsContent>

                    <TabsContent value="visuals" className="min-w-0">
                      <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-4">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <h2 className="text-[17px] font-medium tracking-[-0.01em]">Photos</h2>
                            <p className="text-[12px] text-muted-foreground">
                              {selectedBrand.noLogo ? "This brand skips saved logos on new drafts." : "Add a product photo and a logo if you have one."}
                            </p>
                          </div>
                          <Badge variant="solid" size="compact" color="blue" className="shrink-0">
                            {brandVisualRefs.filter((r) => r.status === "verified").length} verified
                          </Badge>
                        </div>

                        <div className="divide-y divide-border overflow-hidden rounded-2xl bg-card">
                          {brandVisualRefs.length === 0 ? (
                            <p className="p-4 text-[13px] text-muted-foreground">
                              No photos yet. Start with one clear photo of the product.
                            </p>
                          ) : (
                            brandVisualRefs.map((r) => (
                              <div
                                key={r.id}
                                className="flex min-w-0 flex-col gap-1.5 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                              >
                                <div className="min-w-0 space-y-0.5">
                                  <p
                                    dir="auto"
                                    className="break-words [overflow-wrap:anywhere] text-[13px] font-medium text-foreground"
                                  >
                                    {r.label}
                                  </p>
                                  <p className="font-mono text-[11px] text-muted-foreground">
                                    {r.kind === "product_lock" ? "Product photo" : r.kind === "logo" ? "Logo" : "Packaging"}{r.dimensions ? ` · ${r.dimensions}` : ""}
                                  </p>
                                </div>
                                <Badge
                                  variant="dot"
                                  size="compact"
                                  color={r.status === "verified" ? "green" : r.status === "rejected" ? "red" : "amber"}
                                  className="w-fit shrink-0"
                                >
                                  {r.status === "verified" ? "Verified" : r.status === "rejected" ? "Rejected" : "Checking"}
                                </Badge>
                              </div>
                            ))
                          )}
                        </div>

                        <form onSubmit={(e) => void handleAddVisualRef(e)} className="grid gap-2.5 sm:grid-cols-2">
                          <div className="min-w-0">
                            <Input
                              dir="auto"
                              value={refLabel}
                              onChange={(e) => setRefLabel(e.target.value)}
                              placeholder="Name, e.g. Bottle front"
                              required
                            />
                          </div>
                          <div className="min-w-0">
                            <Dropdown
                              ariaLabel="Product"
                              value={refProductId}
                              onChange={setRefProductId}
                              options={[
                                ...(refKind === "logo" ? [{ value: "", label: "All products" }] : []),
                                ...brandProducts.map((p) => ({ value: p.id, label: p.name })),
                              ]}
                            />
                          </div>
                          <div className="min-w-0">
                            <Dropdown
                              ariaLabel="Photo type"
                              value={refKind}
                              onChange={(v) => setRefKind(v as "product_lock" | "packaging" | "logo")}
                              options={[
                                { value: "product_lock", label: "Product photo" },
                                { value: "packaging", label: "Packaging" },
                                { value: "logo", label: "Logo" },
                              ]}
                            />
                          </div>
                          <div className="flex min-w-0 items-center gap-2.5">
                            <input
                              ref={refFileInputRef}
                              id="ref-file"
                              type="file"
                              accept="image/png,image/jpeg,image/webp"
                              onChange={(e) => setRefFile(e.target.files?.[0] ?? null)}
                              className="sr-only"
                              tabIndex={-1}
                              aria-hidden="true"
                            />
                            <Button type="button" variant="secondary" size="default" className="shrink-0" onClick={() => refFileInputRef.current?.click()}>
                              Choose image
                            </Button>
                            <span className="min-w-0 truncate text-[12px] text-muted-foreground" aria-live="polite">
                              {refFile ? refFile.name : "PNG, JPEG or WebP"}
                            </span>
                          </div>
                          <div className="flex justify-end sm:col-span-2">
                            <Button type="submit" variant="primary" size="default">
                              Upload
                            </Button>
                          </div>
                        </form>
                      </div>

                      <BrandAdRules key={selectedBrand.id} brand={selectedBrand} onSave={(change) => saveBrandRules(selectedBrand.id, change)} />

                      <div className="mt-4 min-w-0 rounded-[20px] bg-secondary p-5 space-y-4">
                        <div className="min-w-0">
                          <h2 className="text-[17px] font-medium tracking-[-0.01em]">Font</h2>
                          <p className="text-[12px] text-muted-foreground">
                            The words on your ads use this Google Fonts font. Leave it empty to use ours.
                          </p>
                        </div>
                        <form onSubmit={(e) => void handleSaveFont(e)} className="flex min-w-0 gap-2">
                          <Input
                            className="min-w-0 flex-1"
                            value={fontDraft}
                            onChange={(e) => setFontDraft(e.target.value)}
                            placeholder="Font name, e.g. DM Sans"
                            aria-label="Font name"
                            maxLength={60}
                          />
                          <Button type="submit" variant="secondary" size="default" className="shrink-0">
                            Save
                          </Button>
                        </form>
                      </div>

                      <div className="mt-4 min-w-0 space-y-3 rounded-[20px] bg-secondary p-5">
                        <Label htmlFor="brand-colour" className="text-[17px] font-medium">Accent colour</Label>
                        <p className="text-xs text-muted-foreground">
                          Use a hex colour for a word in a headline. Leave it empty to clear it for new briefs.
                        </p>
                        <form onSubmit={(e) => void handleSaveColour(e)} className="flex min-w-0 items-center gap-2">
                          <Input id="brand-colour" className="min-w-0 flex-1 max-sm:min-h-11" value={colourDraft}
                            onChange={(e) => setColourDraft(e.target.value)} placeholder="#AF3100" />
                          {AccentColourSchema.safeParse(colourDraft).success && (
                            <span className="size-5 shrink-0 rounded-full border" style={{ backgroundColor: colourDraft.trim() }} />
                          )}
                          <Button type="submit" variant="secondary" size="default" className="shrink-0 max-sm:min-h-11">Save</Button>
                        </form>
                      </div>

                      {labelProduct && (
                        <div className="mt-4 min-w-0 rounded-[20px] bg-secondary p-5 space-y-4">
                          <div className="min-w-0">
                            <h2 className="text-[17px] font-medium tracking-[-0.01em]">Label words</h2>
                            <p className="text-[12px] text-muted-foreground">
                              Type the words on the front label, one line each, exactly as printed. The image model is told to copy them letter by letter.
                            </p>
                          </div>
                          <form onSubmit={(e) => void handleSaveLabel(e)} className="min-w-0 space-y-3">
                            {labelBrandProducts.length > 1 && (
                              <Dropdown
                                ariaLabel="Product"
                                value={labelProduct.id}
                                onChange={setLabelProductId}
                                options={labelBrandProducts.map((p) => ({ value: p.id, label: p.name }))}
                              />
                            )}
                            <Textarea
                              dir="auto"
                              rows={4}
                              value={labelDraft}
                              onChange={(e) => setLabelDraft(e.target.value)}
                              readOnly={labelSaving}
                              maxLength={1500}
                              aria-label={`Label words for ${labelProduct.name}`}
                              placeholder={"Oaty\nOat bar\nNo added sugar"}
                            />
                            <div className="flex justify-end">
                              <Button type="submit" variant="secondary" size="default" disabled={labelSaving}>
                                {labelSaving ? "Saving" : "Save"}
                              </Button>
                            </div>
                          </form>
                        </div>
                      )}
                    </TabsContent>

                    <TabsContent value="search" className="min-w-0">
                      <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-4">
                        <div>
                          <h2 className="text-[17px] font-medium tracking-[-0.01em]">Search</h2>
                          <p className="text-[12px] text-muted-foreground">
                            Find any brand, product, fact, or photo.
                          </p>
                        </div>
                        <form onSubmit={(e) => void handleWorkspaceSearch(e)} className="flex min-w-0 gap-2">
                          <Input
                            dir="auto"
                            className="min-w-0 flex-1"
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            placeholder="Search"
                          />
                          <Button type="submit" variant="secondary" size="default" className="shrink-0">
                            Search
                          </Button>
                        </form>
                        {searchHits.length > 0 && (
                          <div className="divide-y divide-border overflow-hidden rounded-2xl bg-card">
                            {searchHits.map((h) => (
                              <div
                                key={`${h.entityType}-${h.entityId}`}
                                className="flex min-w-0 items-center justify-between gap-3 px-3.5 py-2.5"
                              >
                                <div className="min-w-0">
                                  <p dir="auto" className="break-words [overflow-wrap:anywhere] text-[13px] font-medium text-foreground">
                                    {h.title}
                                  </p>
                                  <p dir="auto" className="break-words [overflow-wrap:anywhere] text-[11px] text-muted-foreground">
                                    {h.snippet}
                                  </p>
                                </div>
                                <Badge variant="solid" size="compact" color="gray" className="shrink-0">
                                  {h.entityType.replace(/_/g, " ")}
                                </Badge>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </TabsContent>
                  </Tabs>
                )}
              </div>
            </div>
          </section>
        )}

        {/* SHARES TAB */}
        {!noAssignedBrands && tab === "shares" && (
          <section aria-label="Client Shares and Exports" className="space-y-6">
            <div>
              <p className="text-[14px] text-muted-foreground">
                Share
              </p>
              <div className="mt-1 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
                <div className="min-w-0 space-y-2">
                  <h1 className="text-[28px] font-medium leading-[1.05] tracking-[-0.04em] sm:text-[40px]">
                    {brandCreatives.some((c) => c.approvalState === "approved") ? "Send work to your client" : "Nothing approved to send yet"}
                  </h1>
                  <p className="text-[17px] text-muted-foreground">
                    {brandCreatives.some((c) => c.approvalState === "approved")
                      ? "1. Name a link. 2. Copy it. 3. Send it. Your client approves without signing in."
                      : "Approve drafts in Studio first. They appear on the review link."}
                  </p>
                </div>
                {batches.length > 0 && (
                  <div className="flex items-center gap-2">
                    <Label htmlFor="share-batch-select" className="text-[12px] text-muted-foreground">
                      Brief
                    </Label>
                    <Dropdown
                      id="share-batch-select"
                      value={selectedBatchId || batches[0]?.id || ""}
                      onChange={setSelectedBatchId}
                      options={batches.map((b) => ({ value: b.id, label: b.title }))}
                    />
                  </div>
                )}
              </div>
            </div>

            <div className="grid gap-6 lg:grid-cols-2">
              {/* Review Links */}
              <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-4">
                <div>
                  <h2 className="text-[17px] font-medium tracking-[-0.01em]">Review links</h2>
                  <p className="text-[13px] text-muted-foreground">
                    Your client opens the link, sees the ads that passed checks, and approves or asks for changes. No sign-in. Switch a link off any time.
                  </p>
                </div>

                <form onSubmit={(e) => void handleCreateShare(e)} className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    value={shareLabel}
                    onChange={(e) => setShareLabel(e.target.value)}
                    placeholder="Link name, e.g. Kopi Lab, week 12"
                    required
                  />
                  <Button type="submit" variant="primary" size="default" leadingIcon={Link2}>
                    Create link
                  </Button>
                </form>
                <label className="flex min-h-11 cursor-pointer items-center gap-2.5 text-[13px]">
                  <Checkbox checked={shareViewOnly} onCheckedChange={setShareViewOnly} className="size-5" />
                  View only. The client cannot decide.
                </label>

                <div className="divide-y divide-border overflow-hidden rounded-2xl bg-card">
                  {shares.length === 0 ? (
                    <p className="p-4 text-[13px] text-muted-foreground">
                      No links yet.
                    </p>
                  ) : (
                    shares.map((s) => (
                      <div key={s.id} className="flex items-center justify-between gap-3 p-3.5">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <p className="max-w-full truncate text-[13px] font-medium">{s.label}</p>
                            <Badge
                              variant="dot"
                              size="compact"
                              color={s.status === "active" ? "green" : "gray"}
                            >
                              {s.status === "active" ? "Active" : "Off"}
                            </Badge>
                            {s.viewOnly && (
                              <Badge variant="dot" size="compact" color="gray">
                                View only
                              </Badge>
                            )}
                          </div>
                          <p
                            className={`mt-0.5 font-mono text-[11px] text-muted-foreground ${
                              s.reviewPath.startsWith("http") ? "select-all break-all" : "truncate"
                            }`}
                          >
                            {s.reviewPath}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {s.status === "active" &&
                            (s.reviewPath.startsWith("/") || s.reviewPath.startsWith("http") || s.copyable) && (
                            <Button
                              variant="ghost"
                              size="icon-compact"
                              aria-label="Copy link"
                              onClick={() => void handleCopyShare(s)}
                            >
                              {copiedId === s.id ? (
                                <Check className="h-3.5 w-3.5" />
                              ) : (
                                <Copy className="h-3.5 w-3.5" />
                              )}
                            </Button>
                          )}
                          {s.status === "active" && (
                            <Button
                              variant="destructive"
                              size="compact"
                              onClick={() => void handleRevokeShare(s.id)}
                            >
                              Switch off
                            </Button>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* Exports */}
              {canAdminister && (
              <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-4">
                <div>
                  <h2 className="text-[17px] font-medium tracking-[-0.01em]">Exports</h2>
                  <p className="text-[13px] text-muted-foreground">
                    Download one brief's approved ads as a ZIP, or all your workspace data. Keys are never included. A download link lasts 1 minute.
                  </p>
                </div>

                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="primary"
                    size="default"
                    leadingIcon={Download}
                    onClick={() => void handleCreateExport("batch_pack")}
                  >
                    Download approved ads
                  </Button>
                  <Button
                    variant="secondary"
                    size="default"
                    leadingIcon={Download}
                    onClick={() => void handleCreateExport("org_snapshot")}
                  >
                    Download all workspace data
                  </Button>
                </div>

                <div className="divide-y divide-border overflow-hidden rounded-2xl bg-card">
                  {exportsList.length === 0 ? (
                    <p className="p-4 text-[13px] text-muted-foreground">
                      No exports yet.
                    </p>
                  ) : (
                    exportsList.map((ex) => (
                      <div key={ex.id} className="flex items-center justify-between gap-3 p-3.5">
                        <div>
                          <p className="text-[13px] font-medium">
                            {ex.scope === "batch_pack" ? "Brief" : "Workspace"}
                          </p>
                          <p className="font-mono text-[11px] text-muted-foreground">
                            {ex.createdAt}
                          </p>
                        </div>
                        {isLiveConnected ? (
                          <Button
                            variant="secondary"
                            size="compact"
                            leadingIcon={Download}
                            onClick={() => void handleDownloadExport(ex.id)}
                          >
                            Download
                          </Button>
                        ) : (
                          <Badge variant="solid" size="compact" color="green">
                            Ready
                          </Badge>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
              )}
            </div>
          </section>
        )}

        {/* SETTINGS TAB */}
        {tab === "settings" && (
          <section aria-label="Workspace Settings" className="space-y-6">
            <div>
              <p className="text-[14px] text-muted-foreground">
                Settings
              </p>
              <h1 className="mt-1 text-[28px] font-medium leading-[1.05] tracking-[-0.04em] sm:text-[40px]">
                {!canAdminister
                  ? "Your workspace"
                  : isLiveConnected && !byok.some((k) => k.provider === "fal")
                  ? "Add your fal.ai key"
                  : !grants.some((g) => g.status === "active")
                    ? "Connect your AI"
                    : "People, keys and connected AI"}
              </h1>
              <p className="mt-2 text-[17px] text-muted-foreground">
                {!canAdminister
                  ? "An Owner or an Admin looks after keys, connected AI and downloads."
                  : isLiveConnected && !byok.some((k) => k.provider === "fal")
                  ? "Papa. needs it to make images. You pay fal.ai directly."
                  : !grants.some((g) => g.status === "active")
                    ? "Do the work from your AI: Claude, ChatGPT, Gemini, Grok Bot or Devin."
                    : isLiveConnected
                      ? "Everything is set up. Disconnect an AI any time."
                      : "This is the demo. Sign in to add your keys and connect your AI."}
              </p>
            </div>

            {account}
            {liveConfig && accessToken && activeOrgId && mayEditItems && (
              <PlanAndBilling config={liveConfig} accessToken={accessToken} orgId={activeOrgId} isOwner={yourRole === "owner"} />
            )}

            {canAdminister && (
            <div className="grid gap-6 lg:grid-cols-2">
              {/* BYOK Vault */}
              <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-5">
                <div>
                  <h2 className="text-[17px] font-medium tracking-[-0.01em]">Your fal.ai and Parallel keys</h2>
                  <p className="text-[13px] text-muted-foreground">
                    fal.ai makes the images. Parallel does web research. You pay them directly. Keys are encrypted and never shown again.
                  </p>
                </div>

                {pendingKeySetup && pendingKeySetup.orgId === activeOrgId && (
                  <div
                    role="status"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#1F7A7E]/35 bg-card px-4 py-3 text-[13px]"
                  >
                    <p className="min-w-0 flex-1 text-foreground">
                      Opened from your AI app. Paste your{" "}
                      <span className="font-medium">{pendingKeySetup.provider === "fal" ? "fal.ai" : "Parallel"}</span>{" "}
                      key below and save. This link works once.
                    </p>
                    <Button
                      type="button"
                      variant="ghost"
                      size="default"
                      className="min-h-[44px] shrink-0"
                      onClick={() => {
                        forgetKeySetupToken();
                        setPendingKeySetup(null);
                      }}
                    >
                      Dismiss
                    </Button>
                  </div>
                )}

                <div className="space-y-3">
                  <div
                    className={
                      pendingKeySetup && pendingKeySetup.orgId === activeOrgId && pendingKeySetup.provider === "fal"
                        ? "space-y-1.5 rounded-2xl border border-[#1F7A7E] bg-card p-3"
                        : "space-y-1.5"
                    }
                  >
                    <Label htmlFor="fal-key">fal.ai key · needed to make images</Label>
                    <div className="flex min-w-0 gap-2">
                      <Input
                        ref={bindKeySetupInput("fal")}
                        id="fal-key"
                        type="password"
                        value={falKeyInput}
                        onChange={(e) => setFalKeyInput(e.target.value)}
                        placeholder="Paste key"
                        autoComplete="off"
                        className="min-w-0 flex-1"
                      />
                      <Button
                        type="button"
                        variant="primary"
                        size="default"
                        leadingIcon={KeyRound}
                        className="shrink-0"
                        disabled={savingKeyProvider !== null}
                        onClick={() =>
                          void handleSaveKey("fal", falKeyInput, () => setFalKeyInput(""))
                        }
                      >
                        Save
                      </Button>
                    </div>
                  </div>

                  <div
                    className={
                      pendingKeySetup && pendingKeySetup.orgId === activeOrgId && pendingKeySetup.provider === "parallel"
                        ? "space-y-1.5 rounded-2xl border border-[#1F7A7E] bg-card p-3"
                        : "space-y-1.5"
                    }
                  >
                    <Label htmlFor="parallel-key">Parallel key · optional, for web research</Label>
                    <div className="flex min-w-0 gap-2">
                      <Input
                        ref={bindKeySetupInput("parallel")}
                        id="parallel-key"
                        type="password"
                        value={parallelKeyInput}
                        onChange={(e) => setParallelKeyInput(e.target.value)}
                        placeholder="Paste key"
                        autoComplete="off"
                        className="min-w-0 flex-1"
                      />
                      <Button
                        type="button"
                        variant="secondary"
                        size="default"
                        leadingIcon={KeyRound}
                        className="shrink-0"
                        disabled={savingKeyProvider !== null}
                        onClick={() =>
                          void handleSaveKey("parallel", parallelKeyInput, () =>
                            setParallelKeyInput(""),
                          )
                        }
                      >
                        Save
                      </Button>
                    </div>
                  </div>
                </div>

                <div className="divide-y divide-border overflow-hidden rounded-2xl bg-card">
                  {byok.length === 0 ? (
                    <p className="p-3.5 text-[13px] text-muted-foreground">
                      No keys yet. Add fal.ai to make images.
                    </p>
                  ) : (
                    byok.map((k) => (
                      <div key={k.provider} className="flex items-center justify-between p-3.5">
                        <div>
                          <p className="text-[13px] font-medium">{k.provider === "fal" ? "fal.ai" : "Parallel"}</p>
                          <p className="font-mono text-[11px] text-muted-foreground">
                            {k.keyHint} · saved {k.updatedAt}
                          </p>
                        </div>
                        <Button
                          variant="destructive"
                          size="compact"
                          leadingIcon={Trash2}
                          onClick={() => void handleDeleteKey(k.provider)}
                        >
                          Remove
                        </Button>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* MCP Grants */}
              <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-5">
                <div>
                  <h2 className="text-[17px] font-medium tracking-[-0.01em]">Connected AI</h2>
                  <p className="text-[13px] text-muted-foreground">
                    Let your AI app work in Papa. for you. Disconnect any time.
                  </p>
                </div>

                <ol className="space-y-2 text-[13px] text-foreground">
                  <li className="flex gap-2.5"><span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center rounded-full bg-card text-[11px] font-medium"><span className="centred-label centred-figure">1</span></span><span>In your AI app, add Papa. as a custom connector with this address.</span></li>
                  <li className="flex gap-2.5"><span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center rounded-full bg-card text-[11px] font-medium"><span className="centred-label centred-figure">2</span></span><span>Sign in to Papa. when your AI app asks.</span></li>
                  <li className="flex gap-2.5"><span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center rounded-full bg-card text-[11px] font-medium"><span className="centred-label centred-figure">3</span></span><span>Choose what it can do, and allow it.</span></li>
                </ol>
                {liveConfig ? (
                  <div className="flex min-w-0 items-center gap-2 rounded-xl bg-card px-3 py-2">
                    <code className="min-w-0 flex-1 truncate text-[12px] text-foreground" title={`${liveConfig.apiUrl}/mcp`}>
                      {`${liveConfig.apiUrl}/mcp`}
                    </code>
                    <Button variant="ghost" size="compact" leadingIcon={Copy} onClick={() => handleCopy("mcp-url", `${liveConfig.apiUrl}/mcp`)}>
                      {copiedId === "mcp-url" ? "Copied" : "Copy"}
                    </Button>
                  </div>
                ) : (
                  <p className="rounded-xl bg-card px-3 py-2 text-[12px] text-muted-foreground">Sign in to see your connector address.</p>
                )}

                <div className="divide-y divide-border overflow-hidden rounded-2xl bg-card">
                  {!grants.some((g) => g.status === "active") && (
                    <p className="p-3.5 text-[13px] text-muted-foreground">No AI connected.</p>
                  )}
                  {grants.map((g) => (
                    <div key={g.id} className="flex min-w-0 items-center justify-between gap-3 p-3.5">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[14px] font-medium text-foreground" title={g.clientIdUrl}>
                          {aiAppName(g.clientIdUrl, liveConfig?.apiUrl)}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-2">
                          <Badge
                            variant="dot"
                            size="compact"
                            color={g.status === "active" ? "green" : "gray"}
                          >
                            {g.status === "active" ? "Connected" : "Disconnected"}
                          </Badge>
                          <span className="text-[11px] text-muted-foreground">
                            {g.scopeMode === "read_only" ? "Read only" : "Full access"}
                          </span>
                        </div>
                      </div>
                      {g.status === "active" && (
                        <Button
                          variant="destructive"
                          size="compact"
                          className="shrink-0"
                          onClick={() => void handleRevokeGrant(g.id)}
                        >
                          Disconnect
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
            )}

            {canAdminister && renderActivity(true)}

            {signedInManager && (
              <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-4">
                <div>
                  <h2 className="text-[17px] font-medium tracking-[-0.01em]">Sign-in safety</h2>
                  <p className="text-[13px] text-muted-foreground">
                    On a new device, Papa. emails you 6 digits before a change to keys, AI apps or people. Then not for 30 days.
                  </p>
                </div>
                <div className="divide-y divide-border overflow-hidden rounded-2xl bg-card">
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 p-3.5">
                    <div className="min-w-0">
                      <p className="text-[14px] font-medium">Remembered devices</p>
                      <p className="text-[13px] text-muted-foreground" role={devicesNote ? "status" : undefined}>
                        {devicesNote ?? "Lost a device? Ask every device for a code again. A new password does this by itself."}
                      </p>
                    </div>
                    <Button variant="secondary" className="shrink-0" onClick={() => void handleForgetDevices()}>
                      Forget devices
                    </Button>
                  </div>
                  {mfaOn === false && (
                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 p-3.5">
                      <div className="min-w-0">
                        <p className="text-[14px] font-medium">Authenticator app (optional)</p>
                        <p className="text-[13px] text-muted-foreground">
                          A code from your phone at each sign-in, in place of the email code.
                        </p>
                      </div>
                      <Button variant="secondary" className="shrink-0" onClick={() => setNeedsMfa(true)}>
                        Turn on
                      </Button>
                    </div>
                  )}
                  {mfaOn === true && (
                    <div className="p-3.5">
                      <p className="text-[14px] font-medium">Authenticator app</p>
                      <p className="text-[13px] text-muted-foreground">On. Papa. asks for its code at each sign-in.</p>
                    </div>
                  )}
                </div>
              </div>
            )}

            {codesLeft !== null && mfaOn === true && accessToken && (yourRole === "owner" || yourRole === "admin") && (
              <div className="min-w-0 rounded-[20px] bg-secondary p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="text-[17px] font-medium tracking-[-0.01em]">Recovery codes</h2>
                    <p className="text-[13px] text-muted-foreground">
                      {codesLeft} of 10 left. They get you back in if you lose your phone. New codes end the old ones.
                    </p>
                  </div>
                  <Button variant="secondary" className="shrink-0" onClick={() => setNeedsCodes(true)}>
                    Make new codes
                  </Button>
                </div>
              </div>
            )}

            {/* People */}
            <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-5">
              <div>
                <h2 className="text-[17px] font-medium tracking-[-0.01em]">People</h2>
                <p className="text-[13px] text-muted-foreground">
                  No fee per person. Papa. emails the invite. Its link works once, for that email address only, for 7 days.
                  {signedInManager && " Members start with all brands. Client reviewers start with none. Choose their brands here after they join."}
                </p>
              </div>

              {canManageRole(yourRole, "member") && (
                <form onSubmit={(e) => void handleInvite(e)} className="flex min-w-0 flex-col gap-2 sm:flex-row">
                  <Input
                    type="email"
                    aria-label="Email address to invite"
                    value={inviteEmail}
                    onChange={(e) => setInviteEmail(e.target.value)}
                    placeholder="Their work email"
                    autoComplete="off"
                    required
                    className="min-h-11 min-w-0 flex-1"
                  />
                  <Dropdown
                    ariaLabel="Role"
                    value={shownInviteRole}
                    onChange={(v) => setInviteRole(v as MemberRole)}
                    showFullOptions
                    options={(["member", "client_reviewer", "admin", "owner"] as const)
                      .filter((r) => canManageRole(yourRole, r))
                      .map((r) => ({ value: r, label: ROLE_LABELS[r] }))}
                    className="w-full shrink-0 sm:w-48"
                    triggerClassName="h-11 rounded-full"
                  />
                  <Button type="submit" variant="primary" size="default" className="min-h-11" leadingIcon={Link2}>
                    Send invite
                  </Button>
                </form>
              )}

              <div className="divide-y divide-border overflow-hidden rounded-2xl bg-card">
                {members.map((m) => (
                  <div key={m.userSub} className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 p-3.5">
                    <p className="min-w-0 flex-1 basis-full text-[13px] font-medium [overflow-wrap:anywhere] lg:basis-48">
                      {memberName(m.email)}
                      {m.isYou && <span className="font-normal text-muted-foreground"> (you)</span>}
                    </p>
                    <div className="flex max-w-full flex-wrap items-center gap-1.5">
                      {m.role !== "owner" && canChangeRole(yourRole, m.role, m.role) ? (
                        <Dropdown
                          ariaLabel={`Role of ${memberName(m.email)}`}
                          showFullOptions
                          value={m.role}
                          onChange={(v) => void handleSetRole(m.userSub, v as MemberRole)}
                          options={(["member", "client_reviewer", "admin"] as const)
                            .filter((r) => canChangeRole(yourRole, m.role, r))
                            .map((r) => ({ value: r, label: ROLE_LABELS[r] }))}
                          className="w-48 shrink-0"
                          triggerClassName="h-11 rounded-full"
                        />
                      ) : (
                        <span className="px-1 text-[13px] text-muted-foreground">{ROLE_LABELS[m.role]}</span>
                      )}
                      {(m.role === "member" || m.role === "client_reviewer") && signedInManager && allBrands && liveConfig && accessToken && activeOrgId && (
                        <MemberBrands
                          api={new PapaApiClient(liveConfig.apiUrl, accessToken)}
                          orgId={activeOrgId}
                          member={m}
                          brands={brands}
                          onSaved={(selection) => {
                            setMembers((people) => people.map((person) => person.userSub === m.userSub ? { ...person, ...selection } : person));
                            void loadActivity();
                          }}
                        />
                      )}
                      {yourRole === "owner" && !m.isYou && (m.role === "owner" || m.role === "admin") && liveConfig && accessToken && activeOrgId && (
                        <ResetSignInApp
                          key={activeOrgId}
                          api={new PapaApiClient(liveConfig.apiUrl, accessToken)}
                          orgId={activeOrgId}
                          member={m}
                          onReset={() => void loadActivity()}
                        />
                      )}
                      {(m.isYou || canManageRole(yourRole, m.role)) && (
                        <Button
                          variant="destructive"
                          size="compact"
                          onClick={() => void handleRemoveMember(m.userSub, m.isYou)}
                          className="min-h-11"
                        >
                          {m.isYou ? "Leave" : "Remove"}
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
                {invites.map((i) => (
                  <div key={i.id} className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 p-3.5">
                    <div className="min-w-0 flex-1 basis-full sm:basis-0">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <p className="max-w-full truncate text-[13px] font-medium">{i.email}</p>
                        <Badge variant="dot" size="compact" color="gray">
                          Invited as {ROLE_LABELS[i.role]}
                        </Badge>
                      </div>
                      <p className="mt-0.5 text-[11px] text-muted-foreground">
                        {i.link
                            ? i.emailSent
                              ? "Email sent. You can also copy the link now. It is not shown again."
                              : "Copy the link now and send it. It is not shown again."
                            : isLiveConnected
                              ? "Invite made. The link is not shown again."
                              : "The demo makes no link. Sign in to invite people."}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {i.link && (
                        <Button variant="secondary" size="compact" className="min-h-11" onClick={() => handleCopy(i.id, i.link!)}>
                          {copiedId === i.id ? "Copied" : "Copy link"}
                        </Button>
                      )}
                      {canManageRole(yourRole, i.role) && (
                        <Button variant="destructive" size="compact" className="min-h-11" onClick={() => void handleRevokeInvite(i.id)}>
                          Switch off
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              {yourRole === "owner" && liveConfig && accessToken && activeOrgId && (
                <TransferOwnership
                  key={activeOrgId}
                  api={new PapaApiClient(liveConfig.apiUrl, accessToken)}
                  orgId={activeOrgId}
                  workspace={workspaces.find((o) => o.id === activeOrgId)?.name ?? activeOrgSlug}
                  members={members}
                  onDone={() => reloadWorkspace(authSessionRef, activeOrgId)}
                />
              )}
            </div>
            {liveConfig && accessToken && activeOrgId && mayEditItems && (
              <RecentlyDeleted
                items={deletedItems}
                canRestore={(item) => item.kind === "creative" || yourRole === "owner" || yourRole === "admin"}
                onRestore={handleRestoreItem}
                truncated={deletedItemsTruncated}
                onRetry={() => setDeletedItemsTry((n) => n + 1)}
              />
            )}
            {liveConfig && accessToken && activeOrgId && (yourRole === "owner" || closedOrgs.length > 0) && (
              <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-5">
                <div>
                  <h2 className="text-[17px] font-medium tracking-[-0.01em]">Delete workspace</h2>
                  <p className="text-[13px] text-muted-foreground">
                    A deleted workspace closes for everyone at once. Papa. keeps it for 30 days, so an Owner can restore it. Then it is removed for good.
                  </p>
                </div>
                <div className="divide-y divide-border overflow-hidden rounded-2xl bg-card">
                  {yourRole === "owner" && (
                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 p-3.5">
                      <div className="min-w-0">
                        <p className="text-[14px] font-medium">This workspace</p>
                        <p className="text-[13px] text-muted-foreground" role={deleteNote || deleteAsked ? "status" : undefined}>
                          {deleteNote ??
                            (deleteAsked
                              ? "People, AI apps and review links lose access now. Provider keys are removed now. A plan ends with the month already paid, or with the free trial."
                              : "Every brand, ad, photo and export in it.")}
                        </p>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        {deleteAsked ? (
                          <>
                            <Button variant="secondary" onClick={() => setDeleteAsked(false)}>
                              Keep it
                            </Button>
                            <Button variant="destructive" onClick={() => void handleDeleteWorkspace()}>
                              Delete workspace
                            </Button>
                          </>
                        ) : (
                          <Button
                            variant="destructive"
                            onClick={() => {
                              setDeleteNote(null);
                              setDeleteAsked(true);
                            }}
                          >
                            Delete
                          </Button>
                        )}
                      </div>
                    </div>
                  )}
                  {closedOrgs.map((org) => (
                    <ClosedWorkspaceRow key={org.id} org={org} onRestore={handleRestoreWorkspace} onRemove={handleRemoveWorkspace} />
                  ))}
                </div>
              </div>
            )}
          </section>
        )}
      </main>
      {liveConfig && !accessToken && (
        <footer className="mx-auto w-full max-w-[1320px] px-4 pb-8 sm:px-8">
          <a href="/recover" className="inline-flex min-h-11 items-center text-[13px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
            2FA Reset
          </a>
        </footer>
      )}
      </div>

      {/* Radix Dialog Lightbox Inspector */}
      <Dialog
        open={Boolean(lightboxCreative)}
        onOpenChange={(open) => {
          if (!open) setLightboxCreativeId(null);
        }}
      >
        <DialogContent
          className="max-w-4xl overflow-hidden border-0 p-0 sm:max-w-4xl"
          onKeyDown={(event) => {
            const tag = (event.target as HTMLElement).tagName;
            if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
            if (event.key === "ArrowRight") stepLightbox(1);
            if (event.key === "ArrowLeft") stepLightbox(-1);
          }}
        >
          {lightboxCreative && (
            <div className="grid max-h-[88dvh] overflow-y-auto md:grid-cols-12">
              {/* Artwork Canvas */}
              <div
                className="flex touch-pan-y items-center justify-center bg-[#0B0C0B] p-6 md:col-span-7"
                onTouchStart={(event) => {
                  const touch = event.touches[0];
                  swipeStart.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
                }}
                onTouchEnd={(event) => {
                  const start = swipeStart.current;
                  const touch = event.changedTouches[0];
                  swipeStart.current = null;
                  if (!start || !touch) return;
                  const dx = touch.clientX - start.x;
                  if (Math.abs(dx) > 48 && Math.abs(dx) > 2 * Math.abs(touch.clientY - start.y)) stepLightbox(dx < 0 ? 1 : -1);
                }}
              >
                <div className="aspect-[4/5] w-full max-w-[380px] overflow-hidden rounded-lg border border-white/10">
                  {showPrevious && previousUrls[lightboxCreative.id] ? (
                    <img
                      src={previousUrls[lightboxCreative.id]}
                      alt={`${lightboxCreative.title}, before the refinement round`}
                      className="h-full w-full object-cover"
                      onError={() => void handlePreviousError(lightboxCreative.id, previousUrls[lightboxCreative.id]!)}
                    />
                  ) : !brokenMedia[lightboxCreative.id] && mediaUrls[lightboxCreative.id] ? (
                    <img
                      src={mediaUrls[lightboxCreative.id]}
                      alt={lightboxCreative.title}
                      className="h-full w-full object-cover"
                      onLoad={(event) => {
                        const pending = pendingMediaKeysRef.current[lightboxCreative.id];
                        if (pending && pending.url === event.currentTarget.src) {
                          shownMediaKeysRef.current[lightboxCreative.id] = pending.mediaKey;
                        }
                      }}
                      onError={() => handleMediaError(lightboxCreative.id, mediaUrls[lightboxCreative.id]!)}
                    />
                  ) : isLiveConnected ? (
                    <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[#0B0C0B] p-6 text-center text-[#F5F3EE]">
                      <span className="rounded-full bg-white/10 px-2.5 py-0.5 text-[10px] font-medium uppercase tracking-[0.08em]">
                        {TREATMENT_LABEL[lightboxCreative.treatment]} · {lightboxCreative.stage}
                      </span>
                      {lightboxCreative.stage === "final" ? (
                        <p className="text-[15px] font-medium">
                          {isMakingImage(lightboxCreative.productionState) ? "Copying the file" : "No preview available"}
                        </p>
                      ) : (
                        <>
                          <p className="text-[15px] font-medium">No image yet</p>
                          <p className="text-[12px] text-[#B5B2AA]">Make the image, or wait for it to finish. Then approve.</p>
                        </>
                      )}
                    </div>
                  ) : (
                    <SyntheticAdPreview
                      id={lightboxCreative.id}
                      brand={selectedBrand?.name ?? "Kopi Lab"}
                      productName={lightboxCreative.productName}
                      title={lightboxCreative.title}
                      subtitle={lightboxCreative.subtitle}
                      treatment={lightboxCreative.treatment}
                      directionIndex={lightboxCreative.directionIndex}
                    />
                  )}
                </div>
              </div>

              {/* Inspector Controls */}
              <div className="flex flex-col justify-between gap-5 p-6 md:col-span-5">
                <div className="space-y-4">
                  <DialogHeader>
                    <DialogTitle dir="auto" className="text-lg font-medium tracking-[-0.02em]">
                      {lightboxCreative.title}
                    </DialogTitle>
                    <DialogDescription className="text-[12px]">
                      {TREATMENT_LABEL[lightboxCreative.treatment]} · {lightboxCreative.stage !== "final" ? "Draft" : isEarlierFinal(lightboxCreative) ? "Earlier final" : "Final"} ·{" "}
                      {lightboxCreative.variantLabel ? `${lightboxCreative.variantLabel} · ` : ""}
                      {lightboxCreative.width} × {lightboxCreative.height}
                      {filteredCreatives.length > 1 && lightboxIndex >= 0
                        ? ` · ${lightboxIndex + 1} of ${filteredCreatives.length}`
                        : ""}
                    </DialogDescription>
                  </DialogHeader>

                  {authStatusNote && (
                    <Banner status="warning" onDismiss={() => setAuthStatusNote(null)}>
                      <BannerDescription>{authStatusNote}</BannerDescription>
                    </Banner>
                  )}

                  {(() => {
                    const c = lightboxCreative;
                    const making = isMakingImage(c.productionState);
                    const ready = c.hasImage !== false && (c.productionState === "review_ready" || c.productionState === "completed");
                    const imageLabel = ready ? "Ready" : making ? "Being made" : c.productionState === "failed" ? "Failed. Make it again." : "Not made yet";
                    const rows: Array<[string, string, boolean | null]> = [
                      ["Image", imageLabel, ready ? true : c.productionState === "failed" ? false : null],
                      ["Checks", c.qaStatus === "pass" ? "Passed" : c.qaStatus === "fail" ? "Failed" : "Not run yet", c.qaStatus === "pass" ? true : c.qaStatus === "fail" ? false : null],
                      ["Text is easy to read", c.apcaLc ? `${c.apcaLc >= 40 ? "Yes" : "No"} (contrast ${Math.round(c.apcaLc)})` : "Not measured", c.apcaLc ? c.apcaLc >= 40 : null],
                      ["Decision", c.approvalState === "approved" ? "Approved" : c.approvalState === "changes_requested" ? "Changes asked" : c.approvalState === "rejected" ? "Rejected" : "Waiting for you", c.approvalState === "approved" ? true : c.approvalState === "changes_requested" || c.approvalState === "rejected" ? false : null],
                    ];
                    const asked = changeRequests.filter((r) => r.creativeId === c.id && r.status !== "dismissed");
                    return (
                      <>
                      <ul className="divide-y divide-border overflow-hidden rounded-2xl bg-secondary text-[13px]">
                        {rows.map(([label, value, ok]) => (
                          <li key={label} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                            <span className="text-muted-foreground">{label}</span>
                            <span className="inline-flex items-center gap-1.5 text-right font-medium text-foreground">
                              {ok === true && <Check aria-hidden="true" className="size-3.5 shrink-0 text-[#1F7A7E]" />}
                              {value}
                            </span>
                          </li>
                        ))}
                        {c.productionState === "failed" && c.failureReason && (
                          <li className="whitespace-pre-wrap break-words px-3.5 py-2.5 text-muted-foreground">{c.failureReason}</li>
                        )}
                        {((c.approvalState === "changes_requested" && !asked.some((r) => r.note === c.approvalNote)) || c.approvalState === "rejected") && c.approvalNote && (
                          <li dir="auto" className="whitespace-pre-wrap break-words px-3.5 py-2.5 text-muted-foreground">
                            {c.approvalNote}
                          </li>
                        )}
                      </ul>
                      {asked.length > 0 && (
                        <section aria-label="Changes asked" className="space-y-2">
                          <h3 className="text-[12px] font-medium text-muted-foreground">Changes asked</h3>
                          <ul className="divide-y divide-border overflow-hidden rounded-2xl bg-secondary text-[13px]">
                            {asked.map((r, i) => {
                              // Kinds sent together share one note. It is shown once, under the first.
                              const before = asked[i - 1];
                              const sameAsk = before && before.note === r.note && before.actor === r.actor && before.createdAt === r.createdAt;
                              return (
                              <li key={r.id} className="px-3.5 pb-0.5 pt-2.5">
                                <div className={`min-w-0 ${r.status === "open" ? "" : "text-muted-foreground line-through"}`}>
                                  <p className="font-medium">{changeKindLabel(r.category)}</p>
                                  {r.note && !sameAsk && (
                                    <p dir="auto" className="whitespace-pre-wrap break-words text-muted-foreground">{r.note}</p>
                                  )}
                                  {r.source === "review_link" && !sameAsk && (
                                    <p dir="auto" className="break-words text-[12px] text-muted-foreground">Client, {r.actor}</p>
                                  )}
                                </div>
                                <div className="flex items-center justify-end gap-4">
                                  {r.status === "open" && (
                                    <button
                                      type="button"
                                      aria-label={`Dismiss ${changeKindLabel(r.category)}`}
                                      className="min-h-11 px-1 text-[13px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                                      onClick={() => void handleResolveChange(r, "dismissed")}
                                    >
                                      Dismiss
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="min-h-11 px-1 text-[13px] font-medium text-[#1F7A7E] underline-offset-2 hover:underline"
                                    onClick={() => void handleResolveChange(r, r.status === "open" ? "done" : "open")}
                                  >
                                    {r.status === "open" ? "Mark done" : "Open again"}
                                  </button>
                                </div>
                              </li>
                              );
                            })}
                          </ul>
                        </section>
                      )}
                      {c.hasPrevious && (
                        <div role="group" aria-label="Compare with the image before the round" className="grid grid-cols-2 gap-1 rounded-full bg-secondary p-1 text-[13px]">
                          {([["Before", true], ["After", false]] as const).map(([label, previous]) => (
                            <button
                              key={label}
                              type="button"
                              aria-pressed={showPrevious === previous}
                              className={`inline-flex min-h-11 items-center justify-center rounded-full font-medium transition-colors ${
                                showPrevious === previous ? "bg-background text-foreground" : "text-muted-foreground hover:text-foreground"
                              }`}
                              onClick={() => void togglePrevious(c, previous)}
                            >
                              <span className="centred-label">{label}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      </>
                    );
                  })()}
                </div>

                <div className="space-y-2.5 border-t border-border pt-4">
                  {(() => {
                    const c = lightboxCreative;
                    const hasImage = !isLiveConnected || (Boolean(mediaUrls[c.id]) && !brokenMedia[c.id]);
                    const making = isMakingImage(c.productionState);
                    const canFinal = c.stage === "draft" && !hasFinal(c) && canPromoteToFinal(c);
                    // One round. After that, only an image that was made final can be changed: a change after a final.
                    const canRefine = c.stage === "draft" && hasImage && !making && ((c.refinementRound ?? 0) < 1 || hasFinal(c));
                    const remake = (
                      <>
                        {canRefine && (
                          <Button variant="ghost" size="default" className="w-full" onClick={() => void openRefine(c)}>
                            {finalsOf(c).length > 0 ? "Change it and make a new final" : "Refine this draft"}
                          </Button>
                        )}
                        {isLiveConnected && !making && !hasFinal(c) && !isEarlierFinal(c) && !hasLostItsDraft(c) && (
                          <Button
                            variant={hasImage ? "ghost" : "primary"}
                            size="default"
                            className="w-full"
                            onClick={() => void handleQueueLiveRender(c.id)}
                          >
                            {hasImage ? "Make the image again" : "Make image"}
                          </Button>
                        )}
                      </>
                    );
                    if (showPrevious && c.hasPrevious) {
                      return (
                        <p className="text-[13px] text-muted-foreground">
                          This is the image before the round. Pick After to decide on the new one.
                        </p>
                      );
                    }
                    if (refiningFor === c.id) {
                      const open = changeRequests.filter((r) => r.creativeId === c.id && r.status === "open");
                      return (
                        <form
                          className="space-y-2.5"
                          onChange={() => setCopyBlocked(false)}
                          onSubmit={(event) => {
                            event.preventDefault();
                            void handleRefine(c);
                          }}
                        >
                          <Label htmlFor="refine-scene" className="block text-[13px] text-muted-foreground">
                            Scene
                          </Label>
                          <Textarea
                            id="refine-scene"
                            value={refineScene}
                            onChange={(event) => setRefineScene(event.target.value)}
                            minLength={10}
                            maxLength={2000}
                            rows={4}
                            required={refineStart.scene !== ""}
                            className="block max-h-none min-h-24 rounded-md border-input px-3 py-2 text-base leading-6 shadow-xs transition-[color,box-shadow] hover:bg-transparent focus:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 md:text-sm md:leading-5"
                          />
                          {c.treatment === "headline" && (
                            <>
                              <Label htmlFor="refine-headline" className="block text-[13px] text-muted-foreground">
                                Headline
                              </Label>
                              <Input id="refine-headline" value={refineHeadline} onChange={(event) => setRefineHeadline(event.target.value)} minLength={2} maxLength={120} required />
                              <Label htmlFor="refine-subline" className="block text-[13px] text-muted-foreground">
                                Subline
                              </Label>
                              <Input id="refine-subline" value={refineSubline} onChange={(event) => setRefineSubline(event.target.value)} maxLength={200} />
                              <CopyReview
                                words={{ ...c.idea, headline: refineHeadline, subline: refineSubline }}
                                colour={c.idea?.accentColour}
                              />
                            </>
                          )}
                          {open.length > 0 && (
                            <fieldset className="space-y-1 pt-1">
                              <legend className="text-[13px] text-muted-foreground">This round answers</legend>
                              {open.map((r) => (
                                <label key={r.id} className="flex min-h-11 cursor-pointer items-center gap-2.5 text-[13px]">
                                  <Checkbox
                                    className="size-5"
                                    checked={refinePoints.includes(r.id)}
                                    onCheckedChange={(on) => setRefinePoints((prev) => (on ? [...prev, r.id] : prev.filter((id) => id !== r.id)))}
                                  />
                                  {changeKindLabel(r.category)}
                                </label>
                              ))}
                            </fieldset>
                          )}
                          <p className="text-[12px] text-muted-foreground">One round per draft. The image now is kept to compare.</p>
                          {copyWarning}
                          <div className="grid grid-cols-2 gap-2">
                            <Button type="button" variant="secondary" size="default" onClick={() => setRefiningFor(null)}>
                              Back
                            </Button>
                            <Button type="submit" variant="primary" size="default" disabled={refineBusy || !refineReady(c)}>
                              Make it again
                            </Button>
                          </div>
                        </form>
                      );
                    }
                    if (askingFor === c.id) {
                      return (
                        <form
                          className="space-y-2.5"
                          onSubmit={(event) => {
                            event.preventDefault();
                            void decide(c.id, "changes_requested", { kinds: askKinds, note: askNote });
                          }}
                        >
                          <p className="text-[13px] text-muted-foreground">What is it about?</p>
                          <ChangeKindPicker value={askKinds} onChange={setAskKinds} />
                          <Label htmlFor="ask-note" className="block pt-1 text-[13px] text-muted-foreground">
                            What should change?
                          </Label>
                          <Textarea
                            id="ask-note"
                            value={askNote}
                            onChange={(event) => setAskNote(event.target.value)}
                            maxLength={500}
                            rows={3}
                            required={askKinds.length === 0}
                            className="block max-h-none min-h-24 rounded-md border-input px-3 py-2 text-base leading-6 shadow-xs transition-[color,box-shadow] hover:bg-transparent focus:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 md:text-sm md:leading-5"
                          />
                          <div className="grid grid-cols-2 gap-2">
                            <Button type="button" variant="secondary" size="default" onClick={closeAsk}>
                              Back
                            </Button>
                            <Button type="submit" variant="primary" size="default" disabled={askBusy || (askKinds.length === 0 && !askNote.trim())}>
                              Send
                            </Button>
                          </div>
                        </form>
                      );
                    }
                    if (isLiveConnected && !hasImage) {
                      const finalNote = making ? "Copying the draft you chose. Tap Refresh in Studio to check." : "The final uses the draft you chose.";
                      const draftNote = making ? "The image is being made. It appears here when it is ready." : "Make the image first. Then you can approve it.";
                      return (
                        <>
                          <p className="text-[13px] text-muted-foreground">
                            {c.stage === "final" ? finalNote : draftNote}
                          </p>
                          {remake}
                        </>
                      );
                    }
                    if ((c.stage === "final" && c.approvalState === "approved") || hasFinal(c)) {
                      return (
                        <>
                          <p className="text-[13px] text-muted-foreground">
                            {c.stage !== "final"
                              ? "You chose this draft. Check the file under Finals."
                              : isEarlierFinal(c)
                                ? "An earlier final. Its draft was changed and has a newer final. Share and downloads use the newer one."
                                : "This is a final. Send it to your client, or download it in Share."}
                          </p>
                          <Button variant="primary" size="default" className="w-full" trailingIcon={ArrowRight} onClick={() => {
                              if (c.stage === "draft") {
                                setStudioFilter("finals");
                              } else {
                                if (c.batchId) setSelectedBatchId(c.batchId);
                                setTab("shares");
                              }
                              setLightboxCreativeId(null);
                            }}>
                            {c.stage === "draft" ? "Show finals" : "Go to Share"}
                          </Button>
                          {c.stage === "final" && !isEarlierFinal(c) && (
                            <>
                              <Button variant="ghost" size="default" className="w-full" onClick={() => setAskingFor(c.id)}>
                                Ask for changes instead
                              </Button>
                              {remake}
                            </>
                          )}
                          {c.stage === "draft" && remake}
                        </>
                      );
                    }
                    if (justRejected?.id === c.id && c.approvalState === "rejected") {
                      const kinds = justRejected.kinds;
                      return (
                        <>
                          <p className="text-[13px] text-muted-foreground">Rejected. It stays here for learning and leaves your review. Why? (optional)</p>
                          <RejectKindPicker
                            value={kinds}
                            disabled={askBusy}
                            onChange={(next) => setJustRejected((prev) => (prev && prev.id === c.id ? { ...prev, kinds: next } : prev))}
                          />
                          <div className="grid grid-cols-2 gap-2">
                            {/* Undo for 8 seconds; after that the same action is "Move back to review". */}
                            <Button type="button" variant="secondary" size="default" className="max-sm:h-11" disabled={askBusy} onClick={() => void moveBackToReview(c.id)}>
                              {justRejected.undo ? "Undo" : "Move back"}
                            </Button>
                            <Button type="button" variant="primary" size="default" className="max-sm:h-11" disabled={askBusy} onClick={() => void finishReject(c.id, kinds)}>
                              {kinds.length ? "Save and next" : "Next"}
                            </Button>
                          </div>
                        </>
                      );
                    }
                    if (c.approvalState === "rejected" && c.stage === "draft") {
                      return (
                        <>
                          <p className="text-[13px] text-muted-foreground">
                            Rejected{c.rejectKinds?.length ? `: ${c.rejectKinds.map(rejectKindLabel).join(", ")}` : ""}. It stays here for learning.
                          </p>
                          {mayEditItems && (
                            <Button variant="secondary" size="default" className="w-full max-sm:h-11" disabled={askBusy} onClick={() => void moveBackToReview(c.id)}>
                              Move back to review
                            </Button>
                          )}
                          {remake}
                        </>
                      );
                    }
                    if (c.approvalState === "approved" && c.stage === "draft") {
                      return (
                        <>
                          {!canFinal && (
                            <p className="text-[13px] text-muted-foreground">
                              {c.qaStatus === "fail" ? "It failed a check, so it cannot become a final. Make the image again, or ask for changes." : "It can become a final once its checks have passed."}
                            </p>
                          )}
                          <Button variant="primary" size="default" className="w-full" disabled={!canFinal} onClick={() => void handlePromoteFinal(c)}>
                            Make final
                          </Button>
                          <Button variant="ghost" size="default" className="w-full" onClick={() => setAskingFor(c.id)}>
                            Ask for changes instead
                          </Button>
                          {mayEditItems &&
                            (confirmRejectFor === c.id ? (
                              <div className="space-y-2">
                                <p className="text-[13px] text-muted-foreground">It was approved. Reject it?</p>
                                <div className="grid grid-cols-2 gap-2">
                                  <Button type="button" variant="secondary" size="default" className="max-sm:h-11" onClick={() => setConfirmRejectFor(null)}>
                                    Keep it
                                  </Button>
                                  <Button type="button" variant="primary" size="default" className="max-sm:h-11" disabled={askBusy} onClick={() => void rejectDraft(c.id)}>
                                    Reject
                                  </Button>
                                </div>
                              </div>
                            ) : (
                              <Button variant="ghost" size="default" className="w-full max-sm:h-11" onClick={() => setConfirmRejectFor(c.id)}>
                                Reject instead
                              </Button>
                            ))}
                          {remake}
                        </>
                      );
                    }
                    return (
                      <>
                        {c.qaStatus === "fail" && (
                          <p className="text-[13px] text-muted-foreground">It failed a check. Look closely before you approve.</p>
                        )}
                        <div className="grid grid-cols-2 gap-2">
                          <Button variant="primary" size="default" className="max-sm:h-11" leadingIcon={CheckCircle2} onClick={() => void decide(c.id, "approved")}>
                            Approve
                          </Button>
                          <Button variant="secondary" size="default" className="max-sm:h-11" onClick={() => setAskingFor(c.id)}>
                            Ask for changes
                          </Button>
                        </div>
                        {mayEditItems && c.stage === "draft" && (
                          <Button variant="ghost" size="default" className="w-full max-sm:h-11" disabled={askBusy} onClick={() => void rejectDraft(c.id)}>
                            Reject
                          </Button>
                        )}
                        {remake}
                      </>
                    );
                  })()}

                  {isLiveConnected && mayEditItems && (
                    <DeleteAsk
                      key={lightboxCreative.id}
                      label="Delete this ad"
                      quiet
                      what="Only this ad goes."
                      onDelete={() => handleDeleteItem("creative", lightboxCreative.id)}
                    />
                  )}

                  {!isLiveConnected && (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-[12px] text-muted-foreground">
                      <span>Demo:</span>
                      <button type="button" className="min-h-11 underline-offset-2 hover:text-foreground hover:underline" onClick={() => handleRunQa(lightboxCreative.id, true)}>
                        pass the checks
                      </button>
                      <button type="button" className="min-h-11 underline-offset-2 hover:text-foreground hover:underline" onClick={() => handleRunQa(lightboxCreative.id, false)}>
                        fail the checks
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
