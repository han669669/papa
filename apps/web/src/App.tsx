import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  canPromoteToFinal,
  OUTPUT_TARGETS,
  type ApprovalState,
  type ProductionState,
  type ProviderName,
  type QaStatus,
  type Treatment,
} from "@papa/domain";
import {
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
import { Badge } from "@/components/ui/badge";
import { Banner, BannerDescription, BannerTitle } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SyntheticAdPreview } from "@/components/SyntheticAdPreview";
import {
  clearStoredAccessToken,
  completeCognitoPkceCallback,
  getStoredAccessToken,
  ApiRequestError,
  hasInviteToken,
  type MemberRole,
  PapaApiClient,
  readInviteToken,
  forgetInviteToken,
  rememberOrgId,
  readOrgId,
  readLiveAuthConfig,
  startCognitoPkceLogin,
  endCognitoSession,
} from "./lib/api-client.js";

type TabId = "studio" | "brands" | "shares" | "settings";
type StudioFilter = "all" | "ready" | "approved" | "finals";

interface ShareItem {
  id: string;
  label: string;
  status: "active" | "revoked";
  viewOnly: boolean;
  reviewPath: string;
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
  apcaLc?: number;
  promoted?: boolean;
  subtitle?: string;
  variantLabel?: string;
  palette?: [string, string, string];
}

interface BrandItem {
  id: string;
  name: string;
  slug: string;
}

interface ProductItem {
  id: string;
  brandId: string;
  name: string;
  productUrl?: string;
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

interface AuditItem {
  id: string;
  action: string;
  target: string;
  targetId?: string;
  /** Name of the review link, when a client made the decision on it. */
  via?: string;
  outcome?: string;
  at: string;
}

const ROLE_LABELS: Record<MemberRole, string> = { owner: "Owner", admin: "Admin", member: "Member" };

/** An Admin manages Members only. Only an Owner manages Admins and Owners. The server enforces the same rule. */
function canManage(yours: string, theirs: MemberRole): boolean {
  return yours === "owner" || (yours === "admin" && theirs === "member");
}

/** Says why a change to people or invites was refused, from the API's error code. */
function memberNote(err: unknown, fallback: string): string {
  const code = err instanceof ApiRequestError ? err.code : undefined;
  if (code === "last_owner") return "A workspace needs one Owner. Make another person an Owner first.";
  if (code === "email_mismatch") return "This invite is for another email address. Sign in with that address.";
  if (code === "email_unverified") return "Confirm your email address, then open the invite again.";
  if (code === "already_member") return "You are in this workspace already.";
  if (code === "not_found") return "This invite has ended or was used. Ask for a new one.";
  if (code === "forbidden") return "Your role cannot do this.";
  return fallback;
}

/** Says what stops an image from being made, from the API's error code. */
function renderBlockerNote(err: unknown): string {
  const code = err instanceof ApiRequestError ? err.code : undefined;
  if (code === "product_photo_missing") return "Add and verify a product photo in Brands, then tap Make image.";
  if (code === "byok_key_missing") return "Add a fal.ai key in Settings, then tap Make image.";
  return "The image could not be started. Try again.";
}

/** Customer-facing names. The stored values stay `wild` and `headline`. */
const TREATMENT_LABEL: Record<"wild" | "headline", string> = { wild: "Image only", headline: "Image with headline" };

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
  "creative.qa_pass": "Check passed",
  "creative.qa_fail": "Check failed",
  "creative.qa": "Check run",
  "creative.render_queued": "Image started",
  "creative.approved": "Approved",
  "creative.changes_requested": "Changes asked",
  "creative.approval": "Decision saved",
  "creative.promote_final": "Full-size ad made",
  "visual_reference.create": "Photo added",
  "invite.create": "Person invited",
  "invite.revoke": "Invite switched off",
  "invite.accept": "Person joined",
  "member.role": "Role changed",
  "member.remove": "Person removed",
  "share.create": "Review link made",
  "share.revoke": "Review link switched off",
  "export.create": "Export made",
  "brand.create": "Brand added",
  "product.create": "Product added",
  "brand_fact.add": "Fact added",
  "byok.store": "Key saved",
  "byok.delete": "Key removed",
  "agent_grant.create": "AI connected",
  "agent_grant.revoke": "AI disconnected",
};

function activityLabel(action: string): string {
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
    promoted: true,
    palette: ["#161922", "#263661", "#F5F3EE"],
  },
];

export function App() {
  const [tab, setTab] = useState<TabId>("studio");
  const [studioFilter, setStudioFilter] = useState<StudioFilter>("all");
  const [creatives, setCreatives] = useState<CreativeItem[]>(DEMO_CREATIVES);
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
  const [showNewDraft, setShowNewDraft] = useState(false);
  const [batchPreset, setBatchPreset] = useState<"focused" | "standard" | "expanded">("standard");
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

  const [brands, setBrands] = useState<BrandItem[]>([
    { id: "b-1", name: "Kopi Lab", slug: "kopi-lab" },
  ]);
  const [activeBrandId, setActiveBrandId] = useState<string>("b-1");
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
  const [grants, setGrants] = useState<GrantItem[]>([
    {
      id: "g-1",
      clientIdUrl: "https://claude.ai/oauth/client.json",
      scopeMode: "owner_equivalent",
      status: "active",
    },
  ]);
  const [audits, setAudits] = useState<AuditItem[]>([
    { id: "a-1", action: "Workspace ready", target: "Demo", at: "Just now" },
  ]);
  const [shares, setShares] = useState<ShareItem[]>([]);
  const [shareLabel, setShareLabel] = useState("");
  const [shareViewOnly, setShareViewOnly] = useState(false);
  const [exportsList, setExportsList] = useState<ExportItem[]>([]);
  const [liveConfig] = useState(() => readLiveAuthConfig());
  const [accessToken, setAccessToken] = useState<string | null>(() => getStoredAccessToken());
  const [activeOrgId, setActiveOrgId] = useState<string | null>(null);
  const [authStatusNote, setAuthStatusNote] = useState<string | null>(() =>
    liveConfig && !getStoredAccessToken() && hasInviteToken()
      ? "You have an invite. Sign in or sign up with the invited email address to join."
      : null,
  );
  const [members, setMembers] = useState<Array<{ userSub: string; email: string; role: MemberRole; isYou: boolean }>>(() =>
    // The demo has no server, so it shows one person: you, as the Owner.
    liveConfig ? [] : [{ userSub: "demo-owner", email: "demo@users.invalid", role: "owner", isYou: true }],
  );
  const [invites, setInvites] = useState<Array<{ id: string; email: string; role: MemberRole; link?: string }>>([]);
  const [yourRole, setYourRole] = useState<string>("owner");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<MemberRole>("member");
  const authSessionRef = useRef(0);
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
  const [grantUrl, setGrantUrl] = useState("");
  const [grantScope, setGrantScope] = useState<"owner_equivalent" | "read_only">("owner_equivalent");

  useEffect(() => {
    if (!liveConfig) return;
    let cancelled = false;
    const sessionId = ++authSessionRef.current;
    const isStale = () => cancelled || authSessionRef.current !== sessionId || !getStoredAccessToken();
    void (async () => {
      try {
        const token = await completeCognitoPkceCallback(liveConfig);
        if (cancelled || authSessionRef.current !== sessionId) return;
        setAccessToken(token);
        if (!token) return;
        const api = new PapaApiClient(liveConfig.apiUrl, token);
        let joinedOrgId: string | undefined;
        const inviteToken = readInviteToken();
        if (inviteToken) {
          try {
            joinedOrgId = (await api.acceptInvite(inviteToken)).orgId;
            forgetInviteToken();
            rememberOrgId(joinedOrgId);
          } catch (err) {
            // The server gave its answer, so the link is spent. An expired sign-in or a lost connection keeps it for the next try.
            if (err instanceof ApiRequestError && err.status !== 401 && err.status < 500) forgetInviteToken();
            if (!isStale()) setAuthStatusNote(memberNote(err, "The invite could not be used. Open the link again."));
          }
          if (isStale()) return;
        }
        const { orgs } = await api.listOrgs();
        if (isStale()) return;
        const wantedOrgId = joinedOrgId ?? readOrgId();
        let firstOrgId = orgs.find((o) => o.id === wantedOrgId)?.id ?? orgs[0]?.id;
        if (!firstOrgId) {
          const created = await api.createOrg(
            "My Studio",
            `studio-${Math.random().toString(36).slice(2, 8)}`,
          );
          firstOrgId = created.org.id;
        }
        if (isStale()) return;
        setActiveOrgId(firstOrgId);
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
        ]);
        if (isStale()) return;
        // People load after the first batch, not with it. The stage runs 10 requests at a time, and one more is refused.
        void api
          .listMembers(firstOrgId)
          .then((res) => {
            if (isStale()) return;
            setMembers(res.members);
            setInvites(res.invites);
            setYourRole(res.yourRole);
          })
          .catch(() => undefined);
        if (brandRes.status === "fulfilled") {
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
        }
        if (prodRes.status === "fulfilled") {
          const loadedProducts = prodRes.value.products.map((p) => ({
            id: p.id,
            brandId: p.brandId,
            name: p.name,
            productUrl: p.productUrl ?? undefined,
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
          const titleByBatch = new Map(batchRes.value.batches.map((b) => [b.id, b.title]));
          const brandByBatch = new Map(batchRes.value.batches.map((b) => [b.id, b.brandId]));
          setCreatives(
            creativeRes.value.creatives.map((c) => ({
              id: c.id,
              brandId: brandByBatch.get(c.batchId),
              title: titleByBatch.get(c.batchId) ?? c.batchId,
              treatment: c.treatment,
              stage: c.stage,
              width: c.width,
              height: c.height,
              productionState: c.productionState,
              qaStatus: c.qaStatus,
              approvalState: c.approvalState,
              approvalNote: c.approvalNote,
            })),
          );
        }
        if (shareRes.status === "fulfilled") {
          setShares(
            shareRes.value.shares.map((s) => ({
              id: s.id,
              label: s.label,
              status: s.status,
              viewOnly: !s.canApprove,
              reviewPath: "Link shown once, when made",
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
          setAudits(
            auditRes.value.events.map((ev) => ({
              id: ev.id,
              action: ev.action,
              target: ev.targetType.replace(/_/g, " "),
              targetId: ev.targetId,
              via: typeof ev.metadata?.shareLabel === "string" ? ev.metadata.shareLabel : undefined,
              outcome: ev.outcome,
              at: new Date(ev.createdAt).toLocaleTimeString(),
            })),
          );
        }
      } catch {
        if (!cancelled) {
          clearStoredAccessToken();
          setAccessToken(null);
          setActiveOrgId(null);
          setAuthStatusNote("You were signed out. Sign in again.");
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
    return (
      shares.find((x) => x.id === id)?.label ??
      creatives.find((x) => x.id === id)?.title ??
      brands.find((x) => x.id === id)?.name ??
      products.find((x) => x.id === id)?.name ??
      visualRefs.find((x) => x.id === id)?.label ??
      grants.find((x) => x.id === id)?.clientIdUrl ??
      `${ev.target} ${id.slice(0, 8)}`
    );
  }

  function draftTitle(id: string) {
    return creatives.find((c) => c.id === id)?.title ?? "Draft";
  }

  function pushAudit(action: string, target: string) {
    setAudits((prev) => [
      { id: `a-${Date.now()}`, action, target, at: new Date().toLocaleTimeString() },
      ...prev,
    ]);
  }

  function handleSignOut() {
    authSessionRef.current += 1;
    clearStoredAccessToken();
    setAccessToken(null);
    setActiveOrgId(null);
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
    setGrants([]);
    setAudits([]);
    setMembers([]);
    setInvites([]);
    setYourRole("member");
    setInviteEmail("");
    setParallelKeyInput("");
    setFalKeyInput("");
    setBatchTitle("");
    setBatchProductId("");
    setBatches([]);
    setSelectedBatchId("");
    setBrandName("");
    setProductName("");
    setFactClaim("");
    setFactUrl("");
    setGrantUrl("");
    setShareLabel("");
    setShareViewOnly(false);
    setLightboxCreativeId(null);
    setMediaUrls({});
    setAuthStatusNote(null);
    if (liveConfig) endCognitoSession(liveConfig);
  }

  async function handleCreateCreative(e: FormEvent) {
    e.preventDefault();
    const title = batchTitle.trim();
    if (title.length < 2) return;
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      const activeBrandProducts = products.filter((p) => p.brandId === activeBrandId);
      const targetProduct =
        activeBrandProducts.find((p) => p.id === batchProductId) ?? activeBrandProducts[0];
      if (!targetProduct) {
        setAuthStatusNote("Add a product in Brands first.");
        return;
      }
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.createBatch(activeOrgId, {
          brandId: targetProduct.brandId,
          productId: targetProduct.id,
          treatment: batchTreatment,
          title,
          ...(batchTreatment === "headline" ? { headline: title } : {}),
          prompt:
            batchTreatment === "headline"
              ? "4:5 editorial product photography of the product in a real setting that suits it"
              : `4:5 editorial product photography for ${title}`,
        });
        if (authSessionRef.current !== sid) return;
        let productionState = res.draft.productionState;
        try {
          await api.queueRender(activeOrgId, res.draft.id);
          productionState = "queued";
        } catch (err) {
          setAuthStatusNote(`Brief saved. ${renderBlockerNote(err)}`);
        }
        if (authSessionRef.current !== sid) return;
        setBatches((prev) => [{ id: res.batch.id, title: res.batch.title }, ...prev]);
        setSelectedBatchId(res.batch.id);
        setCreatives((prev) => [
          {
            id: res.draft.id,
            brandId: targetProduct.brandId,
            title: res.batch.title,
            treatment: res.draft.treatment,
            stage: res.draft.stage,
            width: res.draft.width,
            height: res.draft.height,
            productionState,
            qaStatus: res.draft.qaStatus,
            approvalState: res.draft.approvalState,
            approvalNote: res.draft.approvalNote,
          },
          ...prev,
        ]);
        setBatchTitle("");
        setShowNewDraft(false);
        pushAudit("batch.create", title);
        return;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Couldn't save the brief. Try again.");
        return;
      }
    }
    const count = batchPreset === "focused" ? 2 : batchPreset === "expanded" ? 10 : 6;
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
      return {
        id: `c-${now}-${idx + 1}`,
        brandId: activeBrandId || undefined,
        productName: selectedProduct?.name,
        directionIndex: dirIdx,
        title,
        variantLabel: `Idea ${dirIdx + 1}, draft ${(idx % 2) + 1}`,
        subtitle:
          batchTreatment === "wild"
            ? `${dirLabel}.`
            : undefined,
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
      const titleByBatch = new Map(batchRes.batches.map((b) => [b.id, b.title]));
      const brandByBatch = new Map(batchRes.batches.map((b) => [b.id, b.brandId]));
      setCreatives(
        creativeRes.creatives.map((c) => ({
          id: c.id,
          brandId: brandByBatch.get(c.batchId),
          title: titleByBatch.get(c.batchId) ?? c.batchId,
          treatment: c.treatment,
          stage: c.stage,
          width: c.width,
          height: c.height,
          productionState: c.productionState,
          qaStatus: c.qaStatus,
          approvalState: c.approvalState,
          approvalNote: c.approvalNote,
        })),
      );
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

  async function handleSetApproval(id: string, approvalState: ApprovalState) {
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      if (approvalState === "pending") return;
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.setApproval(activeOrgId, id, approvalState, shownMediaKeysRef.current[id]);
        if (authSessionRef.current !== sid) return;
        setCreatives((prev) =>
          prev.map((c) =>
            c.id === id
              ? {
                  ...c,
                  productionState: res.creative.productionState,
                  qaStatus: res.creative.qaStatus,
                  approvalState: res.creative.approvalState,
                  approvalNote: res.creative.approvalNote,
                }
              : c,
          ),
        );
        pushAudit(approvalState === "approved" ? "creative.approved" : "creative.changes_requested", draftTitle(id));
        return;
      } catch (err) {
        if (authSessionRef.current === sid) {
          if (err instanceof ApiRequestError && err.status === 409) {
            setAuthStatusNote("This image changed. Look at the new one, then approve.");
            void handleOpenLightbox(id);
          } else {
            setAuthStatusNote("Couldn't save your decision. Try again.");
          }
        }
        return;
      }
    }
    setCreatives((prev) => prev.map((c) => (c.id === id ? { ...c, approvalState } : c)));
    pushAudit(approvalState === "approved" ? "creative.approved" : "creative.changes_requested", draftTitle(id));
  }

  async function handlePromoteFinal(item: CreativeItem) {
    if (!canPromoteToFinal(item) || item.stage !== "draft" || item.promoted) return;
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
        } catch {
          setAuthStatusNote("Full-size ad added. Tap Make image.");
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
          promoted: true,
        };
        setCreatives((prev) => [
          liveFinal,
          ...prev.map((c) => (c.id === item.id ? { ...c, promoted: true } : c)),
        ]);
        pushAudit("creative.promote_final", item.title);
        return;
      } catch {
        if (authSessionRef.current === sid) {
          setAuthStatusNote("Couldn't make the final. Try again.");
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
      promoted: true,
    };
    setCreatives((prev) => [
      finalItem,
      ...prev.map((c) => (c.id === item.id ? { ...c, promoted: true } : c)),
    ]);
    pushAudit("creative.promote_final", item.title);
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
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Couldn't add the brand. Try again.");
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

  async function handleSaveKey(provider: ProviderName, raw: string, clear: () => void) {
    const trimmed = raw.trim();
    if (trimmed.length < 8) return;
    const sid = authSessionRef.current;
    let hint = maskKey(trimmed);
    let updatedAt = new Date().toLocaleTimeString();
    if (liveConfig) {
      if (!accessToken || !activeOrgId) {
        setAuthStatusNote("Sign in to save keys.");
        return;
      }
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.saveByok(activeOrgId, provider, trimmed);
        if (authSessionRef.current !== sid) return;
        hint = res.credential.keyHint;
        updatedAt = new Date(res.credential.updatedAt).toLocaleTimeString();
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Couldn't save the key. Try again.");
        return;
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

  async function handleAddGrant(e: FormEvent) {
    e.preventDefault();
    const url = grantUrl.trim();
    if (!url.startsWith("https://")) return;
    const sid = authSessionRef.current;
    let id = `g-${Date.now()}`;
    if (liveConfig) {
      if (!accessToken || !activeOrgId) {
        setAuthStatusNote("Sign in to connect an AI.");
        return;
      }
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.createGrant(activeOrgId, url, grantScope);
        if (authSessionRef.current !== sid) return;
        id = res.grant.id;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Couldn't connect. Check the link and try again.");
        return;
      }
    }
    setGrants((prev) => [{ id, clientIdUrl: url, scopeMode: grantScope, status: "active" }, ...prev]);
    setGrantUrl("");
    pushAudit("agent_grant.create", url);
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
    if (!liveConfig || !accessToken || !activeOrgId) return;
    const sid = authSessionRef.current;
    try {
      const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
      const res = await api.getCreativeMedia(activeOrgId, creativeId);
      if (authSessionRef.current !== sid) return;
      setBrokenMedia((prev) => {
        if (!prev[creativeId]) return prev;
        const next = { ...prev };
        delete next[creativeId];
        return next;
      });
      // The key counts as seen only when the browser has drawn this image (see onLoad).
      delete shownMediaKeysRef.current[creativeId];
      pendingMediaKeysRef.current[creativeId] = { url: res.url, mediaKey: res.mediaKey };
      setMediaUrls((prev) => ({ ...prev, [creativeId]: res.url }));
    } catch {
      if (authSessionRef.current !== sid) return;
      setMediaUrls((prev) => {
        if (!(creativeId in prev)) return prev;
        const next = { ...prev };
        delete next[creativeId];
        return next;
      });
    }
  }

  async function handleInvite(e: FormEvent) {
    e.preventDefault();
    const email = inviteEmail.trim().toLowerCase();
    if (!email) return;
    if (liveConfig) {
      if (!accessToken || !activeOrgId) {
        setAuthStatusNote("Sign in to invite a person.");
        return;
      }
      const sid = authSessionRef.current;
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.createInvite(activeOrgId, email, inviteRole);
        if (authSessionRef.current !== sid) return;
        const link = `${window.location.origin}${res.invitePath}`;
        setInvites((prev) => [{ id: res.invite.id, email: res.invite.email, role: res.invite.role, link }, ...prev]);
      } catch (err) {
        if (authSessionRef.current === sid) setAuthStatusNote(memberNote(err, "Couldn't make the invite. Try again."));
        return;
      }
    } else {
      setInvites((prev) => [
        { id: `inv-${Date.now()}`, email, role: inviteRole, link: `${window.location.origin}/invite/demo` },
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
    setMembers((prev) => prev.map((m) => (m.userSub === userSub ? { ...m, role } : m)));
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
    setMembers((prev) => prev.filter((m) => m.userSub !== userSub));
    pushAudit("member.remove", "Person");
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
  const selectedBrand = brands.find((b) => b.id === activeBrandId) ?? brands[0] ?? null;
  const brandProducts = selectedBrand ? products.filter((p) => p.brandId === selectedBrand.id) : [];
  const brandFacts = selectedBrand ? facts.filter((f) => f.brandId === selectedBrand.id) : [];
  const brandVisualRefs = selectedBrand ? visualRefs.filter((r) => r.brandId === selectedBrand.id) : [];
  const hasVerifiedPackshot = brandVisualRefs.some(
    (r) => r.status === "verified" && r.kind === "product_lock",
  );
  const brandCreatives = creatives.filter(
    (item) => !selectedBrand || !item.brandId || item.brandId === selectedBrand.id,
  );
  const isNeedsDecision = (item: CreativeItem) =>
    item.approvalState === "pending" &&
    (!isLiveConnected ||
      item.productionState === "review_ready" ||
      item.productionState === "completed");

  const filteredCreatives = brandCreatives.filter((item) => {
    if (studioFilter === "ready") return isNeedsDecision(item);
    if (studioFilter === "approved") return item.approvalState === "approved";
    if (studioFilter === "finals") return item.stage === "final";
    return true;
  });

  // In the open ad, a swipe or an arrow key moves to the next ad in the list.
  const lightboxIndex = filteredCreatives.findIndex((item) => item.id === lightboxCreativeId);
  // A decision can remove the open ad from the filtered list. Its last place still says which ads are next to it.
  const lastLightboxIndex = useRef(0);
  if (lightboxIndex >= 0) lastLightboxIndex.current = lightboxIndex;
  const stepLightbox = (step: number) => {
    const from = lightboxIndex >= 0 ? lightboxIndex + step : lastLightboxIndex.current + (step > 0 ? 0 : -1);
    const next = filteredCreatives[from];
    if (next) void handleOpenLightbox(next.id);
  };
  const swipeStart = useRef<{ x: number; y: number } | null>(null);

  const pendingDecisionCount = brandCreatives.filter(isNeedsDecision).length;
  const finalsReadyCount = brandCreatives.filter(
    (c) => c.stage === "final" && c.approvalState === "approved",
  ).length;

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
          <div className="flex min-w-0 items-center gap-3">
            <a
              href="/"
              aria-label="Papa. Studio"
              onClick={(e) => {
                e.preventDefault();
                setTab("studio");
              }}
              className="inline-flex shrink-0 items-center gap-2 text-[18px] font-medium tracking-[-0.04em]"
            >
              <span>
                Papa<span className="text-[#1F7A7E]">.</span>
              </span>
            </a>

            {brands.length > 0 && (
              <select
                aria-label="Active brand"
                value={selectedBrand?.id ?? ""}
                onChange={(e) => {
                  setActiveBrandId(e.target.value);
                  setProductBrandId(e.target.value);
                  setFactBrandId(e.target.value);
                }}
                className="h-9 max-w-[170px] appearance-none truncate rounded-full border-0 bg-[rgba(38,38,35,0.8)] bg-[url('data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22%20viewBox=%220%200%2012%2012%22%20fill=%22none%22%20stroke=%22%23FBFAF7%22%20stroke-width=%221.5%22%20stroke-linecap=%22round%22%20stroke-linejoin=%22round%22%3E%3Cpath%20d=%22M3%204.5l3%203%203-3%22/%3E%3C/svg%3E')] bg-[length:12px_12px] bg-[right_12px_center] bg-no-repeat pl-3.5 pr-9 text-[13px] text-[#FBFAF7] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
              >
                {brands.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            )}
          </div>

          <nav
            className="order-3 flex w-full items-center justify-between rounded-full bg-[rgba(38,38,35,0.8)] p-1 md:absolute md:left-1/2 md:order-none md:w-auto md:-translate-x-1/2 md:justify-start"
            aria-label="Workspace sections"
          >
            {(
              [
                ["studio", "Studio"],
                ["brands", "Brands"],
                ["shares", "Shares"],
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

          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1.5 text-[13px] text-[#FBFAF7]/60">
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
                Sign in
              </button>
            )}
            {liveConfig && accessToken && (
              <button
                type="button"
                onClick={handleSignOut}
                className="inline-flex h-9 items-center rounded-[10px] border border-white/15 px-3.5 text-[14px] text-[#FBFAF7] transition-colors hover:border-white/40 focus-visible:outline-white"
              >
                Sign out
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
        {tab === "studio" && (
          <section aria-label="Creative Studio" className="space-y-6">
            {/* Overview-first Urgent Status Bar + One Primary Action */}
            <div className="flex flex-col gap-6 pb-4 sm:flex-row sm:items-end sm:justify-between">
              <div className="min-w-0 space-y-2">
                <p className="text-[14px] text-muted-foreground">
                  {selectedBrand ? selectedBrand.name : "Studio"}
                </p>
                <h1 className="text-[28px] font-medium leading-[1.05] tracking-[-0.04em] text-foreground sm:text-[40px]">
                  {pendingDecisionCount > 0
                    ? `${pendingDecisionCount} ${pendingDecisionCount === 1 ? "draft needs" : "drafts need"} you`
                    : finalsReadyCount > 0
                      ? `${finalsReadyCount} ${finalsReadyCount === 1 ? "final is" : "finals are"} ready to share`
                      : "Start a new brief"}
                </h1>
                <p className="text-[17px] text-muted-foreground">
                  {pendingDecisionCount > 0
                    ? "Open a draft. Check it. Approve or ask for changes."
                    : creatives.length > 0
                      ? "All caught up. Share finals or start a new brief."
                      : "Pick a product and a style. Drafts appear here."}
                </p>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {isLiveConnected && (
                  <Button
                    variant="secondary"
                    size="default"
                    leadingIcon={RefreshCw}
                    onClick={() => void refreshLiveCreatives()}
                  >
                    Refresh
                  </Button>
                )}
                <Button
                  variant="primary"
                  size="default"
                  leadingIcon={Plus}
                  onClick={() => setShowNewDraft(true)}
                >
                  New brief
                </Button>
              </div>
            </div>

            {/* Filter strip */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex max-w-full items-center overflow-x-auto rounded-full bg-secondary p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                {(
                  [
                    ["all", `All (${creatives.length})`],
                    ["ready", `To review (${pendingDecisionCount})`],
                    [
                      "approved",
                      `Approved (${creatives.filter((c) => c.approvalState === "approved").length})`,
                    ],
                    ["finals", `Finals (${finalsReadyCount})`],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setStudioFilter(id)}
                    aria-pressed={studioFilter === id}
                    className={`inline-flex h-8 shrink-0 items-center rounded-full px-3.5 text-[13px] transition-colors ${
                      studioFilter === id
                        ? "bg-card text-foreground shadow-[0_1px_2px_rgba(25,27,25,0.08)]"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <p className="text-[12px] text-muted-foreground">4:5</p>
            </div>

            {/* 4:5 Creative Contact Sheet (Max 2 elements per card footer: title + 1 status badge) */}
            {filteredCreatives.length === 0 ? (
              <div className="rounded-[20px] bg-secondary px-6 py-24 text-center">
                <p className="text-[15px] font-medium text-foreground">
                  {creatives.length === 0 ? "No drafts yet" : "Nothing here"}
                </p>
                <p className="mt-1 text-[13px] text-muted-foreground">
                  {creatives.length === 0 ? "Start a brief to make your first drafts." : "Try another filter."}
                </p>
                <div className="mt-5 flex justify-center">
                  <Button
                    variant="primary"
                    size="default"
                    leadingIcon={Plus}
                    onClick={() => setShowNewDraft(true)}
                  >
                    New brief
                  </Button>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {filteredCreatives.map((item) => {
                  const previewUrl = !brokenMedia[item.id] ? mediaUrls[item.id] : undefined;
                  const statusInfo =
                    item.stage === "final"
                      ? { label: "Final ready", color: "green" as const }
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
                            onError={() =>
                              setBrokenMedia((prev) => ({ ...prev, [item.id]: true }))
                            }
                            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
                          />
                        ) : isLiveConnected ? (
                          <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[#0B0C0B] p-6 text-center text-[#F5F3EE]">
                            <span className="rounded-full bg-white/10 px-2.5 py-0.5 text-[10px] font-medium uppercase tracking-[0.08em]">
                              {TREATMENT_LABEL[item.treatment]} · {item.stage}
                            </span>
                            <p className="text-[14px] font-medium">No image yet</p>
                            <p className="text-[12px] text-[#B5B2AA]">
                              Open it to make the image.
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
                          {item.variantLabel && (
                            <p className="mt-0.5 text-[12px] text-muted-foreground">{item.variantLabel}</p>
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

                <form onSubmit={(e) => void handleCreateCreative(e)} className="mt-4 space-y-4">
                  <div className="space-y-1.5">
                    <Label htmlFor="batch-title">
                      {batchTreatment === "headline" ? "Headline (exact words)" : "Brief name"}
                    </Label>
                    <Input
                      id="batch-title"
                      dir="auto"
                      value={batchTitle}
                      onChange={(e) => setBatchTitle(e.target.value)}
                      placeholder={batchTreatment === "headline" ? "Steeped 18 hours. Never bitter." : "Cold brew, summer"}
                      required
                    />
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="batch-treatment">Kind of ad</Label>
                      <select
                        id="batch-treatment"
                        value={batchTreatment}
                        onChange={(e) => setBatchTreatment(e.target.value as Treatment)}
                        className="flex h-9 w-full rounded-[10px] border border-input bg-card px-3 text-[13px] text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <option value="wild">Image only</option>
                        <option value="headline">Image with headline</option>
                      </select>
                    </div>

                    {!isLiveConnected && (
                      <div className="space-y-1.5">
                        <Label htmlFor="batch-preset">Drafts</Label>
                        <select
                          id="batch-preset"
                          value={batchPreset}
                          onChange={(e) =>
                            setBatchPreset(e.target.value as "focused" | "standard" | "expanded")
                          }
                          className="flex h-9 w-full rounded-[10px] border border-input bg-card px-3 text-[13px] text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <option value="focused">2 (1 idea)</option>
                          <option value="standard">6 (3 ideas)</option>
                          <option value="expanded">10 (5 ideas)</option>
                        </select>
                      </div>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="batch-product">Product</Label>
                    <select
                      id="batch-product"
                      value={batchProductId}
                      onChange={(e) => setBatchProductId(e.target.value)}
                      className="flex h-9 w-full rounded-[10px] border border-input bg-card px-3 text-[13px] text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {brandProducts.length === 0 ? (
                        <option value="">Add a product in Brands first</option>
                      ) : (
                        brandProducts.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))
                      )}
                    </select>
                  </div>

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
        {tab === "brands" && (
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
                  <Badge
                    variant="solid"
                    size="compact"
                    color={
                      brandProducts.length > 0 &&
                      brandFacts.some((f) => f.verified) &&
                      hasVerifiedPackshot
                        ? "green"
                        : "amber"
                    }
                  >
                    {brandProducts.length > 0 &&
                    brandFacts.some((f) => f.verified) &&
                    hasVerifiedPackshot
                      ? "Ready"
                      : "Not yet"}
                  </Badge>
                </div>
                <div className="mt-3 grid gap-2 sm:grid-cols-4 text-[12px]">
                  {[
                    ["Brand added", Boolean(selectedBrand)],
                    ["A product", brandProducts.length > 0],
                    ["A product photo", hasVerifiedPackshot],
                    ["A verified fact", brandFacts.some((f) => f.verified)],
                  ].map(([label, ok]) => (
                    <div
                      key={String(label)}
                      className="flex items-center gap-2 rounded-xl bg-card px-3 py-2"
                    >
                      <CheckCircle2
                        className={`h-3.5 w-3.5 shrink-0 ${ok ? "text-[#16794B]" : "text-muted-foreground/40"}`}
                      />
                      <span className={ok ? "font-medium text-foreground" : "text-muted-foreground"}>
                        {label}
                      </span>
                    </div>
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
                </div>
              </div>

              {/* Active brand detail with Radix Tabs + overflow-safe wrapping */}
              <div className="min-w-0 lg:col-span-8 space-y-6">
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
                    <TabsList className="w-full justify-start overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                      <TabsTrigger value="truth" className="flex-none px-3">Products and facts</TabsTrigger>
                      <TabsTrigger value="visuals" className="flex-none px-3">
                        Photos ({brandVisualRefs.length})
                      </TabsTrigger>
                      <TabsTrigger value="search" className="flex-none px-3">Search</TabsTrigger>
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
                                className="flex min-w-0 items-center justify-between gap-3 px-3.5 py-2.5 text-[13px]"
                              >
                                <span dir="auto" className="min-w-0 break-words [overflow-wrap:anywhere] font-medium">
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
                    </TabsContent>

                    <TabsContent value="visuals" className="min-w-0">
                      <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-4">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <h2 className="text-[17px] font-medium tracking-[-0.01em]">Photos</h2>
                            <p className="text-[12px] text-muted-foreground">
                              Photos of the real product, and your logo. Every ad starts from them.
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

                        <form onSubmit={(e) => void handleAddVisualRef(e)} className="grid gap-2.5 sm:grid-cols-12">
                          <div className="min-w-0 sm:col-span-4">
                            <Input
                              dir="auto"
                              value={refLabel}
                              onChange={(e) => setRefLabel(e.target.value)}
                              placeholder="Name, e.g. Bottle front"
                              required
                            />
                          </div>
                          <div className="min-w-0 sm:col-span-3">
                            <select
                              value={refProductId}
                              onChange={(e) => setRefProductId(e.target.value)}
                              aria-label="Product"
                              className="h-9 w-full min-w-0 rounded-lg border border-input bg-card px-2.5 text-[13px]"
                            >
                              {refKind === "logo" && <option value="">All products</option>}
                              {brandProducts.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="min-w-0 sm:col-span-2">
                            <select
                              value={refKind}
                              onChange={(e) =>
                                setRefKind(e.target.value as "product_lock" | "packaging" | "logo")
                              }
                              aria-label="Photo type"
                              className="h-9 w-full min-w-0 rounded-lg border border-input bg-card px-2.5 text-[13px]"
                            >
                              <option value="product_lock">Product photo</option>
                              <option value="packaging">Packaging</option>
                              <option value="logo">Logo</option>
                            </select>
                          </div>
                          <div className="min-w-0 sm:col-span-3">
                            <input
                              ref={refFileInputRef}
                              type="file"
                              accept="image/png,image/jpeg,image/webp"
                              onChange={(e) => setRefFile(e.target.files?.[0] ?? null)}
                              className="block w-full min-w-0 text-[11px] text-muted-foreground file:mr-2 file:rounded-md file:border file:border-border file:bg-secondary file:px-2 file:py-1.5 file:text-[11px] file:font-medium"
                            />
                          </div>
                          <div className="sm:col-span-12 flex justify-end">
                            <Button type="submit" variant="primary" size="default">
                              Upload
                            </Button>
                          </div>
                        </form>
                      </div>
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
        {tab === "shares" && (
          <section aria-label="Client Shares and Exports" className="space-y-6">
            <div>
              <p className="text-[14px] text-muted-foreground">
                Shares
              </p>
              <div className="mt-1 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
                <h1 className="text-[28px] font-medium leading-[1.05] tracking-[-0.04em] sm:text-[40px]">
                  Send work to clients
                </h1>
                {batches.length > 0 && (
                  <div className="flex items-center gap-2">
                    <Label htmlFor="share-batch-select" className="text-[12px] text-muted-foreground">
                      Brief
                    </Label>
                    <select
                      id="share-batch-select"
                      value={selectedBatchId || batches[0]?.id || ""}
                      onChange={(e) => setSelectedBatchId(e.target.value)}
                      className="h-8 rounded-[10px] border border-input bg-card px-2.5 text-[12px] text-foreground shadow-xs"
                    >
                      {batches.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.title}
                        </option>
                      ))}
                    </select>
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
                  <input
                    type="checkbox"
                    checked={shareViewOnly}
                    onChange={(e) => setShareViewOnly(e.target.checked)}
                    className="size-4 shrink-0 accent-foreground"
                  />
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
                          <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                            {s.reviewPath}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {(s.reviewPath.startsWith("/") || s.reviewPath.startsWith("http")) && (
                            <Button
                              variant="ghost"
                              size="icon-compact"
                              aria-label="Copy link"
                              onClick={() => handleCopy(s.id, s.reviewPath)}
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
              <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-4">
                <div>
                  <h2 className="text-[17px] font-medium tracking-[-0.01em]">Exports</h2>
                  <p className="text-[13px] text-muted-foreground">
                    Download one brief's approved ads as a ZIP, or all your workspace data. Keys are never included. A download link lasts 5 minutes.
                  </p>
                </div>

                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="primary"
                    size="default"
                    leadingIcon={Download}
                    onClick={() => void handleCreateExport("batch_pack")}
                  >
                    Export brief
                  </Button>
                  <Button
                    variant="secondary"
                    size="default"
                    leadingIcon={Download}
                    onClick={() => void handleCreateExport("org_snapshot")}
                  >
                    Export workspace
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
                People, keys and connected AI
              </h1>
            </div>

            <div className="grid gap-6 lg:grid-cols-2">
              {/* BYOK Vault */}
              <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-5">
                <div>
                  <h2 className="text-[17px] font-medium tracking-[-0.01em]">Your fal.ai and Parallel keys</h2>
                  <p className="text-[13px] text-muted-foreground">
                    fal.ai makes the images. Parallel does web research. You pay them directly. Keys are encrypted and never shown again.
                  </p>
                </div>

                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="fal-key">fal.ai API key</Label>
                    <div className="flex min-w-0 gap-2">
                      <Input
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
                        onClick={() =>
                          void handleSaveKey("fal", falKeyInput, () => setFalKeyInput(""))
                        }
                      >
                        Save
                      </Button>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="parallel-key">Parallel API key</Label>
                    <div className="flex min-w-0 gap-2">
                      <Input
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
                    Let Claude, ChatGPT, Grok Bot, or Devin work in Papa. for you. Disconnect any time.
                  </p>
                </div>

                <form onSubmit={(e) => void handleAddGrant(e)} className="space-y-2.5">
                  <Label htmlFor="grant-url">Link from your AI app</Label>
                  <Input
                    id="grant-url"
                    value={grantUrl}
                    onChange={(e) => setGrantUrl(e.target.value)}
                    placeholder="https://claude.ai/oauth/client.json"
                    required
                  />
                  <div className="flex min-w-0 gap-2">
                    <select
                      aria-label="Access level"
                      value={grantScope}
                      onChange={(e) =>
                        setGrantScope(e.target.value as "owner_equivalent" | "read_only")
                      }
                      className="flex h-9 min-w-0 flex-1 rounded-[10px] border border-input bg-card px-3 text-[13px] text-foreground shadow-xs"
                    >
                      <option value="owner_equivalent">Full access</option>
                      <option value="read_only">Read only</option>
                    </select>
                    <Button type="submit" variant="primary" size="default" className="shrink-0">
                      Connect
                    </Button>
                  </div>
                </form>

                <div className="divide-y divide-border overflow-hidden rounded-2xl bg-card">
                  {!grants.some((g) => g.status === "active") && (
                    <p className="p-3.5 text-[13px] text-muted-foreground">No AI connected.</p>
                  )}
                  {grants.map((g) => (
                    <div key={g.id} className="flex min-w-0 items-center justify-between gap-3 p-3.5">
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-mono text-[12px] text-foreground">
                          {g.clientIdUrl}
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

            {/* People */}
            <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-5">
              <div>
                <h2 className="text-[17px] font-medium tracking-[-0.01em]">People</h2>
                <p className="text-[13px] text-muted-foreground">
                  No fee per person. An invite link works once, for that email address only, for 7 days.
                </p>
              </div>

              {canManage(yourRole, "member") && (
                <form onSubmit={(e) => void handleInvite(e)} className="flex min-w-0 flex-col gap-2 sm:flex-row">
                  <Input
                    type="email"
                    aria-label="Email address to invite"
                    value={inviteEmail}
                    onChange={(e) => setInviteEmail(e.target.value)}
                    placeholder="Their work email"
                    autoComplete="off"
                    required
                    className="min-w-0 flex-1"
                  />
                  <select
                    aria-label="Role"
                    value={inviteRole}
                    onChange={(e) => setInviteRole(e.target.value as MemberRole)}
                    className="h-11 shrink-0 rounded-full border border-border bg-card px-4 text-[14px]"
                  >
                    {(["member", "admin", "owner"] as const)
                      .filter((r) => canManage(yourRole, r))
                      .map((r) => (
                        <option key={r} value={r}>
                          {ROLE_LABELS[r]}
                        </option>
                      ))}
                  </select>
                  <Button type="submit" variant="primary" size="default" leadingIcon={Link2}>
                    Make invite link
                  </Button>
                </form>
              )}

              <div className="divide-y divide-border overflow-hidden rounded-2xl bg-card">
                {members.map((m) => (
                  <div key={m.userSub} className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 p-3.5">
                    <p className="min-w-0 flex-1 basis-full truncate text-[13px] font-medium sm:basis-0">
                      {m.email.endsWith("@users.invalid") ? "Workspace owner" : m.email}
                      {m.isYou && <span className="font-normal text-muted-foreground"> (you)</span>}
                    </p>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {canManage(yourRole, m.role) ? (
                        <select
                          aria-label={`Role of ${m.email}`}
                          value={m.role}
                          onChange={(e) => void handleSetRole(m.userSub, e.target.value as MemberRole)}
                          className="h-9 rounded-full border border-border bg-card px-3 text-[13px]"
                        >
                          {(["member", "admin", "owner"] as const)
                            .filter((r) => canManage(yourRole, r))
                            .map((r) => (
                              <option key={r} value={r}>
                                {ROLE_LABELS[r]}
                              </option>
                            ))}
                        </select>
                      ) : (
                        <span className="px-1 text-[13px] text-muted-foreground">{ROLE_LABELS[m.role]}</span>
                      )}
                      {(m.isYou || canManage(yourRole, m.role)) && (
                        <Button
                          variant="destructive"
                          size="compact"
                          onClick={() => void handleRemoveMember(m.userSub, m.isYou)}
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
                        {i.link ? "Copy the link now and send it. It is not shown again." : "Link sent by you. Not shown again."}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {i.link && (
                        <Button variant="secondary" size="compact" onClick={() => handleCopy(i.id, i.link!)}>
                          {copiedId === i.id ? "Copied" : "Copy link"}
                        </Button>
                      )}
                      {canManage(yourRole, i.role) && (
                        <Button variant="destructive" size="compact" onClick={() => void handleRevokeInvite(i.id)}>
                          Switch off
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Audit Trail */}
            <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-3">
              <h2 className="text-[17px] font-medium tracking-[-0.01em]">Activity</h2>
              <div className="divide-y divide-border overflow-hidden rounded-2xl bg-card text-[12px]">
                {audits.slice(0, 12).map((ev) => (
                  <div key={ev.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
                      <span className="font-medium text-foreground">
                        {ev.via ? (ev.outcome === "approved" ? "Client approved" : "Client asked for changes") : activityLabel(ev.action)}
                      </span>
                      <span dir="auto" className="break-words [overflow-wrap:anywhere] text-muted-foreground first-letter:uppercase">
                        {auditTargetName(ev)}
                        {ev.via ? `, on the link "${ev.via}"` : ""}
                      </span>
                    </div>
                    <span className="shrink-0 text-[11px] text-muted-foreground">{ev.at}</span>
                  </div>
                ))}
              </div>
            </div>
          </section>
        )}
      </main>
      </div>

      {/* Radix Dialog Lightbox Inspector */}
      <Dialog
        open={Boolean(lightboxCreative)}
        onOpenChange={(open) => {
          if (!open) setLightboxCreativeId(null);
        }}
      >
        <DialogContent
          className="max-w-4xl overflow-hidden p-0 sm:max-w-4xl"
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
                  {!brokenMedia[lightboxCreative.id] && mediaUrls[lightboxCreative.id] ? (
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
                      onError={() =>
                        setBrokenMedia((prev) => ({ ...prev, [lightboxCreative.id]: true }))
                      }
                    />
                  ) : isLiveConnected ? (
                    <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[#0B0C0B] p-6 text-center text-[#F5F3EE]">
                      <span className="rounded-full bg-white/10 px-2.5 py-0.5 text-[10px] font-medium uppercase tracking-[0.08em]">
                        {TREATMENT_LABEL[lightboxCreative.treatment]} · {lightboxCreative.stage}
                      </span>
                      <p className="text-[15px] font-medium">No image yet</p>
                      <p className="text-[12px] text-[#B5B2AA]">
                        Make the image, or wait for it to finish. Then approve.
                      </p>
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
                      {TREATMENT_LABEL[lightboxCreative.treatment]} · {lightboxCreative.stage === "final" ? "Final" : "Draft"} ·{" "}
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

                  <div className="grid grid-cols-2 gap-3 rounded-2xl bg-secondary p-3.5 text-[12px]">
                    <div>
                      <p className="text-muted-foreground">Image</p>
                      <p className="mt-0.5 font-medium first-letter:uppercase">
                        {lightboxCreative.productionState.replace(/_/g, " ")}
                      </p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">Checks</p>
                      <p className="mt-0.5 font-medium first-letter:uppercase">
                        {lightboxCreative.qaStatus === "pass" ? "Passed" : lightboxCreative.qaStatus === "fail" ? "Failed" : "Not run"}
                      </p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">Approval</p>
                      <p className="mt-0.5 font-medium">
                        {lightboxCreative.approvalState === "approved" ? "Approved" : lightboxCreative.approvalState === "changes_requested" ? "Changes asked" : "To review"}
                      </p>
                      {lightboxCreative.approvalState === "changes_requested" && lightboxCreative.approvalNote && (
                        <p dir="auto" className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">
                          {lightboxCreative.approvalNote}
                        </p>
                      )}
                    </div>
                    <div>
                      <p className="text-muted-foreground">Text contrast</p>
                      <p className="mt-0.5 font-mono font-medium">
                        {lightboxCreative.apcaLc
                          ? `${lightboxCreative.apcaLc >= 40 ? "Clear" : "Too low"} (${Math.round(lightboxCreative.apcaLc)})`
                          : "Not measured"}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="space-y-2.5 border-t border-border pt-4">
                  {isLiveConnected &&
                    lightboxCreative.productionState !== "queued" &&
                    lightboxCreative.productionState !== "generating" && (
                      <Button
                        variant="primary"
                        size="default"
                        className="w-full"
                        onClick={() => void handleQueueLiveRender(lightboxCreative.id)}
                      >
                        {mediaUrls[lightboxCreative.id] ? "Make again" : "Make image"}
                      </Button>
                    )}

                  {!isLiveConnected && (
                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        variant="secondary"
                        size="default"
                        onClick={() => handleRunQa(lightboxCreative.id, true)}
                      >
                        Mark as passed (demo)
                      </Button>
                      <Button
                        variant="secondary"
                        size="default"
                        onClick={() => handleRunQa(lightboxCreative.id, false)}
                      >
                        Mark as failed (demo)
                      </Button>
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-2">
                    <Button
                      variant="primary"
                      size="default"
                      leadingIcon={CheckCircle2}
                      disabled={
                        isLiveConnected &&
                        (!mediaUrls[lightboxCreative.id] || Boolean(brokenMedia[lightboxCreative.id]))
                      }
                      onClick={() => void handleSetApproval(lightboxCreative.id, "approved")}
                    >
                      Approve
                    </Button>
                    <Button
                      variant="secondary"
                      size="default"
                      onClick={() =>
                        void handleSetApproval(lightboxCreative.id, "changes_requested")
                      }
                    >
                      Ask for changes
                    </Button>
                  </div>

                  {lightboxCreative.stage === "draft" && (
                    <Button
                      variant="primary"
                      size="default"
                      className="w-full"
                      disabled={
                        !canPromoteToFinal(lightboxCreative) || Boolean(lightboxCreative.promoted)
                      }
                      onClick={() => void handlePromoteFinal(lightboxCreative)}
                    >
                      {lightboxCreative.promoted
                        ? "Final made"
                        : "Make final (1536 × 1920)"}
                    </Button>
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
