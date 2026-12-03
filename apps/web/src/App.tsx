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
  Layers,
  Link2,
  LogIn,
  LogOut,
  Plus,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Sparkles,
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
  PapaApiClient,
  readLiveAuthConfig,
  startCognitoPkceLogin,
} from "./lib/api-client.js";

type TabId = "studio" | "brands" | "shares" | "settings";
type StudioFilter = "all" | "ready" | "approved" | "finals";

interface ShareItem {
  id: string;
  label: string;
  status: "active" | "revoked";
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
  apcaLc?: number;
  promoted?: boolean;
  subtitle?: string;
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
  at: string;
}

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

function PapaMark({ className = "h-5 w-5" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <rect x="12" y="8" width="12" height="48" fill="currentColor" />
      <path
        d="M29 8H37.5C46.6127 8 54 15.3873 54 24.5C54 33.6127 46.6127 41 37.5 41H29V29.5H37C40.0376 29.5 42.5 27.2614 42.5 24.5C42.5 21.7386 40.0376 19.5 37 19.5H29V8Z"
        fill="currentColor"
      />
      <circle cx="46.5" cy="49.5" r="6.5" fill="#3659CF" />
    </svg>
  );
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
    subtitle: "Pure image, zero overlay copy. Exact tin proportion lock.",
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
    subtitle: "Verified price claim from source URL. Ready for client handoff.",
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
    { id: "a-1", action: "org.ready", target: "a11-dev (BYOK mode)", at: "Just now" },
  ]);
  const [shares, setShares] = useState<ShareItem[]>([]);
  const [shareLabel, setShareLabel] = useState("");
  const [exportsList, setExportsList] = useState<ExportItem[]>([]);
  const [liveConfig] = useState(() => readLiveAuthConfig());
  const [accessToken, setAccessToken] = useState<string | null>(() => getStoredAccessToken());
  const [activeOrgId, setActiveOrgId] = useState<string | null>(null);
  const [authStatusNote, setAuthStatusNote] = useState<string | null>(null);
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
        const { orgs } = await api.listOrgs();
        if (isStale()) return;
        let firstOrgId = orgs[0]?.id;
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
            })),
          );
        }
        if (shareRes.status === "fulfilled") {
          setShares(
            shareRes.value.shares.map((s) => ({
              id: s.id,
              label: s.label,
              status: s.status,
              reviewPath: "(token shown once on creation)",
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
        if (grantRes.status === "fulfilled") {
          setGrants(grantRes.value.grants);
        }
        if (auditRes.status === "fulfilled") {
          setAudits(
            auditRes.value.events.map((ev) => ({
              id: ev.id,
              action: ev.action,
              target: `${ev.targetType}:${ev.targetId}`,
              at: new Date(ev.createdAt).toLocaleTimeString(),
            })),
          );
        }
      } catch {
        if (!cancelled) {
          clearStoredAccessToken();
          setAccessToken(null);
          setActiveOrgId(null);
          setAuthStatusNote("Live API session expired. Sign in again to continue.");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [liveConfig]);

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
    setLightboxCreativeId(null);
    setMediaUrls({});
    setAuthStatusNote(null);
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
        setAuthStatusNote("Add a product to the selected brand in Brands before creating a live brief.");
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
          prompt: `4:5 editorial product photography for ${title}`,
        });
        if (authSessionRef.current !== sid) return;
        let productionState = res.draft.productionState;
        try {
          await api.queueRender(activeOrgId, res.draft.id);
          productionState = "queued";
        } catch {
          setAuthStatusNote(
            "Draft saved. Add a fal.ai key in Settings -> BYOK Vault and click Queue render.",
          );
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
          },
          ...prev,
        ]);
        setBatchTitle("");
        setShowNewDraft(false);
        pushAudit("batch.create", `${title} (${batchTreatment})`);
        return;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Could not create live creative batch.");
        return;
      }
    }
    const count = batchPreset === "focused" ? 2 : batchPreset === "expanded" ? 10 : 6;
    const selectedProduct = products.find((p) => p.id === batchProductId) ?? brandProducts[0];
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
        title: `${title} (Dir ${dirIdx + 1}, Draft ${(idx % 2) + 1})`,
        subtitle:
          batchTreatment === "wild"
            ? `${dirLabel}. Pure image concept, zero overlay copy.`
            : `${dirLabel}. Approved headline lock with deterministic APCA check.`,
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
        `Created ${count} interactive demo drafts. Sign in to save and render via live API.`,
      );
    }
    pushAudit("batch.create", `${title} (${batchTreatment}, ${count} drafts)`);
  }

  function handleRunQa(id: string, pass: boolean) {
    if (liveConfig && accessToken && activeOrgId) return;
    setCreatives((prev) =>
      prev.map((c) =>
        c.id === id ? { ...c, qaStatus: pass ? "pass" : "fail", apcaLc: pass ? 74.2 : 28.0 } : c,
      ),
    );
    pushAudit("creative.qa", `${id} (${pass ? "pass" : "fail"})`);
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
        })),
      );
    } catch {
      if (authSessionRef.current === sid) setAuthStatusNote("Could not refresh creatives from live API.");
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
      pushAudit("creative.render_queued", id);
    } catch {
      if (authSessionRef.current === sid) {
        setAuthStatusNote("Save a fal.ai BYOK key in Settings before queueing a live render.");
      }
    } finally {
      queuingRenderIdsRef.current.delete(id);
    }
  }

  async function handleSetApproval(id: string, approvalState: ApprovalState) {
    const sid = authSessionRef.current;
    if (liveConfig) {
      if (!accessToken || !activeOrgId) {
        setAuthStatusNote("Sign in with Cognito to update approvals.");
        return;
      }
      if (approvalState === "pending") return;
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.setApproval(activeOrgId, id, approvalState);
        if (authSessionRef.current !== sid) return;
        setCreatives((prev) =>
          prev.map((c) =>
            c.id === id
              ? {
                  ...c,
                  productionState: res.creative.productionState,
                  qaStatus: res.creative.qaStatus,
                  approvalState: res.creative.approvalState,
                }
              : c,
          ),
        );
        pushAudit("creative.approval", `${id} (${approvalState})`);
        return;
      } catch {
        if (authSessionRef.current === sid) {
          setAuthStatusNote("Could not update approval state against live API.");
        }
        return;
      }
    }
    setCreatives((prev) => prev.map((c) => (c.id === id ? { ...c, approvalState } : c)));
    pushAudit("creative.approval", `${id} (${approvalState})`);
  }

  async function handlePromoteFinal(item: CreativeItem) {
    if (!canPromoteToFinal(item) || item.stage !== "draft" || item.promoted) return;
    const sid = authSessionRef.current;
    if (liveConfig) {
      if (!accessToken || !activeOrgId) {
        setAuthStatusNote("Sign in with Cognito to promote finals.");
        return;
      }
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.promoteFinal(activeOrgId, item.id);
        if (authSessionRef.current !== sid) return;
        let finalState: ProductionState = res.creative.productionState;
        try {
          await api.queueRender(activeOrgId, res.creative.id);
          finalState = "queued";
        } catch {
          setAuthStatusNote("Final promoted; click Queue render once a fal.ai key is saved.");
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
          promoted: true,
        };
        setCreatives((prev) => [
          liveFinal,
          ...prev.map((c) => (c.id === item.id ? { ...c, promoted: true } : c)),
        ]);
        pushAudit("creative.promote_final", `${item.title} (${liveFinal.width}x${liveFinal.height})`);
        return;
      } catch {
        if (authSessionRef.current === sid) {
          setAuthStatusNote("Could not promote final creative against live API.");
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
    pushAudit("creative.promote_final", `${item.title} (${finalItem.width}x${finalItem.height})`);
  }

  async function handleAddVisualRef(e: FormEvent) {
    e.preventDefault();
    const label = refLabel.trim();
    const targetBrandId = activeBrandId || brands[0]?.id;
    if (label.length < 2 || !targetBrandId) return;
    const brandProductsList = products.filter((p) => p.brandId === targetBrandId);
    const targetProductId =
      brandProductsList.find((p) => p.id === refProductId)?.id ?? brandProductsList[0]?.id;
    if (refKind === "product_lock" && !targetProductId) {
      setAuthStatusNote("Add a product to this brand before uploading a product-lock reference.");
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
        setAuthStatusNote("Choose a PNG, JPEG, or WebP image file before uploading.");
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
        pushAudit("visual_reference.create", `${label} (${refKind})`);
        setRefLabel("");
        setRefFile(null);
        if (refFileInputRef.current) refFileInputRef.current.value = "";
        return;
      } catch {
        if (authSessionRef.current === sid) {
          setAuthStatusNote("Could not save visual reference against live API.");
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
    pushAudit("visual_reference.create", `${label} (${refKind})`);
    if (liveConfig && !accessToken) {
      setAuthStatusNote("Added to interactive demo preview. Sign in to upload to private S3.");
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
          setAuthStatusNote("Could not search workspace against live API.");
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
        .map((r) => ({ entityType: "visual_reference", entityId: r.id, title: r.label, snippet: r.kind })),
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
        setAuthStatusNote("Sign in with Cognito to create review links.");
        return;
      }
      const targetBatchId = selectedBatchId || batches[0]?.id;
      if (!targetBatchId) {
        setAuthStatusNote("Create a creative batch first before creating a live client review link.");
        return;
      }
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.createShare(activeOrgId, targetBatchId, label);
        if (authSessionRef.current !== sid) return;
        setShares((prev) => [
          {
            id: res.share.id,
            label: res.share.label,
            status: res.share.status,
            reviewPath: `${liveConfig.apiUrl}${res.reviewPath}`,
          },
          ...prev,
        ]);
        setShareLabel("");
        pushAudit("share.create", label);
        return;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Could not create live client review link.");
        return;
      }
    }
    const item: ShareItem = {
      id: `sh-${Date.now()}`,
      label,
      status: "active",
      reviewPath: `/r/papa_sh_${Math.random().toString(36).slice(2, 12)}`,
    };
    setShares((prev) => [item, ...prev]);
    setShareLabel("");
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
        if (authSessionRef.current === sid) setAuthStatusNote("Could not revoke review link against live API.");
        return;
      }
    }
    setShares((prev) => prev.map((s) => (s.id === id ? { ...s, status: "revoked" } : s)));
    pushAudit("share.revoke", id);
  }

  async function handleCreateExport(scope: "org_snapshot" | "batch_pack") {
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      const targetBatchId = scope === "batch_pack" ? selectedBatchId || batches[0]?.id : undefined;
      if (scope === "batch_pack" && !targetBatchId) {
        setAuthStatusNote("Create a live batch in Studio before exporting a batch pack.");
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
        pushAudit("export.create", scope);
        return;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Could not create live export.");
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
    pushAudit("export.create", scope);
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
      if (authSessionRef.current === sid) setAuthStatusNote("Could not refresh export download URL.");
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
        setAuthStatusNote("Sign in with Cognito to save brands.");
        return;
      }
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.createBrand(activeOrgId, name, slug);
        if (authSessionRef.current !== sid) return;
        id = res.brand.id;
        slug = res.brand.slug;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Could not create brand against live API.");
        return;
      }
    }
    setBrands((prev) => [{ id, name, slug }, ...prev]);
    setActiveBrandId(id);
    setProductBrandId(id);
    setFactBrandId(id);
    setBrandName("");
    pushAudit("brand.create", `${name} (${slug})`);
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
        setAuthStatusNote("Sign in with Cognito to save products.");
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
        if (authSessionRef.current === sid) setAuthStatusNote("Could not create product against live API.");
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
        setAuthStatusNote("Sign in with Cognito to save brand facts.");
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
        if (authSessionRef.current === sid) setAuthStatusNote("Could not save brand fact against live API.");
        return;
      }
    }
    setFacts((prev) => [{ id, brandId: targetBrandId, claim, sourceUrl, verified }, ...prev]);
    setFactClaim("");
    setFactUrl("");
    pushAudit("brand_fact.add", verified ? "verified claim" : "unverified claim");
  }

  async function handleSaveKey(provider: ProviderName, raw: string, clear: () => void) {
    const trimmed = raw.trim();
    if (trimmed.length < 8) return;
    const sid = authSessionRef.current;
    let hint = maskKey(trimmed);
    let updatedAt = new Date().toLocaleTimeString();
    if (liveConfig) {
      if (!accessToken || !activeOrgId) {
        setAuthStatusNote("Sign in with Cognito to save BYOK keys.");
        return;
      }
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.saveByok(activeOrgId, provider, trimmed);
        if (authSessionRef.current !== sid) return;
        hint = res.credential.keyHint;
        updatedAt = new Date(res.credential.updatedAt).toLocaleTimeString();
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Could not save BYOK key against live API.");
        return;
      }
    }
    setByok((prev) => [
      { provider, keyHint: hint, updatedAt },
      ...prev.filter((item) => item.provider !== provider),
    ]);
    clear();
    pushAudit("byok.store", `${provider} (${hint})`);
  }

  async function handleDeleteKey(provider: ProviderName) {
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        await api.deleteByok(activeOrgId, provider);
        if (authSessionRef.current !== sid) return;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Could not delete BYOK key against live API.");
        return;
      }
    }
    setByok((prev) => prev.filter((item) => item.provider !== provider));
    pushAudit("byok.delete", provider);
  }

  async function handleAddGrant(e: FormEvent) {
    e.preventDefault();
    const url = grantUrl.trim();
    if (!url.startsWith("https://")) return;
    const sid = authSessionRef.current;
    let id = `g-${Date.now()}`;
    if (liveConfig) {
      if (!accessToken || !activeOrgId) {
        setAuthStatusNote("Sign in with Cognito to manage agent grants.");
        return;
      }
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.createGrant(activeOrgId, url, grantScope);
        if (authSessionRef.current !== sid) return;
        id = res.grant.id;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Could not create agent grant against live API.");
        return;
      }
    }
    setGrants((prev) => [{ id, clientIdUrl: url, scopeMode: grantScope, status: "active" }, ...prev]);
    setGrantUrl("");
    pushAudit("agent_grant.create", `${url} (${grantScope})`);
  }

  async function handleRevokeGrant(id: string) {
    const sid = authSessionRef.current;
    if (liveConfig && accessToken && activeOrgId) {
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        await api.revokeGrant(activeOrgId, id);
        if (authSessionRef.current !== sid) return;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Could not revoke agent grant against live API.");
        return;
      }
    }
    setGrants((prev) => prev.map((g) => (g.id === id ? { ...g, status: "revoked" } : g)));
    pushAudit("agent_grant.revoke", id);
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
    (r) => r.status === "verified" && (r.kind === "product_lock" || r.kind === "packaging"),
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

  const pendingDecisionCount = brandCreatives.filter(isNeedsDecision).length;
  const finalsReadyCount = brandCreatives.filter(
    (c) => c.stage === "final" && c.approvalState === "approved",
  ).length;

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      <a
        href="#workspace-main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-[#3659CF] focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-white"
      >
        Skip to workspace
      </a>

      {/* Studio Top Bar */}
      <header className="sticky top-0 z-30 border-b border-border bg-background/92 backdrop-blur-md">
        <div className="mx-auto flex min-h-14 max-w-6xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2 sm:px-6 lg:px-8">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 min-w-0">
            <a
              href="/"
              onClick={(e) => {
                e.preventDefault();
                setTab("studio");
              }}
              className="inline-flex items-center gap-2 text-[17px] font-bold tracking-[-0.03em] text-foreground shrink-0"
            >
              <PapaMark className="h-5 w-5 text-foreground" />
              <span>
                Papa<span className="text-[#3659CF]">.</span>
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
                className="h-8 max-w-[160px] truncate rounded-lg border border-border bg-card px-2.5 text-[12px] font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3659CF]"
              >
                {brands.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            )}

            <Separator orientation="vertical" className="hidden h-5 sm:block" />

            <nav className="flex items-center gap-1" aria-label="Workspace sections">
              {(
                [
                  ["studio", "Studio", Layers],
                  ["brands", "Brands", ShieldCheck],
                  ["shares", "Shares", Link2],
                  ["settings", "Settings", Settings2],
                ] as const
              ).map(([id, label, Icon]) => {
                const active = tab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setTab(id)}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors ${
                      active
                        ? "bg-foreground text-background"
                        : "text-muted-foreground hover:bg-black/[0.045] hover:text-foreground"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="flex items-center gap-2">
            <Badge
              variant="dot"
              size="compact"
              color={isLiveConnected ? "green" : "accent"}
              className="hidden sm:inline-flex"
            >
              {isLiveConnected ? "Live workspace" : "Interactive demo"}
            </Badge>

            {liveConfig && !accessToken && (
              <Button
                variant="primary"
                size="compact"
                leadingIcon={LogIn}
                onClick={() => void startCognitoPkceLogin(liveConfig)}
              >
                Sign in
              </Button>
            )}
            {liveConfig && accessToken && (
              <Button variant="secondary" size="compact" leadingIcon={LogOut} onClick={handleSignOut}>
                Sign out
              </Button>
            )}
          </div>
        </div>
      </header>

      {/* Main Canvas */}
      <main id="workspace-main" className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 lg:px-8">
        {isOffline && (
          <div className="mb-6" role="alert">
            <Banner status="error">
              <BannerTitle className="inline-flex items-center gap-1.5">
                <WifiOff className="h-3.5 w-3.5" /> You are offline
              </BannerTitle>
              <BannerDescription>
                Changes cannot be saved to the workspace until your connection returns.
              </BannerDescription>
            </Banner>
          </div>
        )}

        {authStatusNote && (
          <div className="mb-6" role="status">
            <Banner status="warning" onDismiss={() => setAuthStatusNote(null)}>
              <BannerTitle>Workspace notice</BannerTitle>
              <BannerDescription>{authStatusNote}</BannerDescription>
            </Banner>
          </div>
        )}

        {/* STUDIO TAB */}
        {tab === "studio" && (
          <section aria-label="Creative Studio" className="space-y-6">
            {/* Overview-first Urgent Status Bar + One Primary Action */}
            <div className="flex flex-col gap-4 rounded-2xl border border-border bg-card p-5 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-1">
                <p className="text-[12px] font-semibold uppercase tracking-[0.08em] text-[#3659CF]">
                  {selectedBrand ? selectedBrand.name : "Workspace"} · Studio
                </p>
                <h1 className="text-xl font-semibold tracking-[-0.025em] text-foreground sm:text-2xl">
                  {pendingDecisionCount > 0
                    ? `${pendingDecisionCount} ${pendingDecisionCount === 1 ? "draft needs" : "drafts need"} your decision`
                    : finalsReadyCount > 0
                      ? `${finalsReadyCount} ${finalsReadyCount === 1 ? "final is" : "finals are"} ready to share`
                      : "Start your next static ad batch"}
                </h1>
                <p className="text-[13px] text-muted-foreground">
                  {pendingDecisionCount > 0
                    ? "Open any draft below to inspect accuracy checks, approve your pick, or promote to final."
                    : "All current drafts are decided. Queue a new brief or share finals with your client."}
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
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
              <div className="flex flex-wrap items-center gap-1">
                {(
                  [
                    ["all", `All (${creatives.length})`],
                    ["ready", `Needs decision (${pendingDecisionCount})`],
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
                    className={`rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors ${
                      studioFilter === id
                        ? "bg-foreground text-background"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <p className="text-[12px] text-muted-foreground">4:5 static format</p>
            </div>

            {/* 4:5 Creative Contact Sheet (Max 2 elements per card footer: title + 1 status badge) */}
            {filteredCreatives.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-border bg-card/60 px-6 py-16 text-center">
                <p className="text-[15px] font-semibold text-foreground">No creatives match this filter.</p>
                <p className="mt-1 text-[13px] text-muted-foreground">
                  Switch filters or create a new brief to generate 4:5 drafts.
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
              <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
                {filteredCreatives.map((item) => {
                  const previewUrl = !brokenMedia[item.id] ? mediaUrls[item.id] : undefined;
                  const statusInfo =
                    item.stage === "final"
                      ? { label: "Final ready", color: "green" as const }
                      : item.qaStatus === "fail"
                        ? { label: "QA check failed", color: "red" as const }
                        : item.approvalState === "approved"
                          ? { label: "Ready for final", color: "blue" as const }
                          : item.approvalState === "changes_requested"
                            ? { label: "Changes requested", color: "amber" as const }
                            : { label: "Needs approval", color: "amber" as const };
                  return (
                    <article
                      key={item.id}
                      className="group flex min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-card transition-all duration-150 hover:-translate-y-0.5 hover:border-foreground/25 hover:shadow-[0_12px_28px_-14px_rgba(25,27,25,0.16)]"
                    >
                      <button
                        type="button"
                        aria-label={`Inspect ${item.title} (${item.treatment.toUpperCase()})`}
                        onClick={() => void handleOpenLightbox(item.id)}
                        className="relative aspect-[4/5] w-full overflow-hidden text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3659CF]"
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
                          <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[#161716] p-6 text-center text-[#F5F3EE]">
                            <span className="rounded-full bg-white/10 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em]">
                              {item.treatment} · {item.stage}
                            </span>
                            <p className="text-[14px] font-semibold">Artwork not rendered yet</p>
                            <p className="text-[12px] text-[#B5B2AA]">
                              Open to queue a live render before approval.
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

                      <div className="flex items-center justify-between gap-3 px-4 py-3.5 min-w-0">
                        <h3
                          dir="auto"
                          className="min-w-0 truncate text-[14px] font-semibold tracking-[-0.01em] text-foreground"
                        >
                          {item.title}
                        </h3>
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
                  <DialogTitle className="text-lg font-semibold tracking-[-0.02em]">
                    New creative brief
                  </DialogTitle>
                  <DialogDescription className="text-[13px] text-muted-foreground">
                    Choose a product and treatment for {selectedBrand?.name ?? "your brand"}.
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
                    <Label htmlFor="batch-title">Brief title or approved headline</Label>
                    <Input
                      id="batch-title"
                      dir="auto"
                      value={batchTitle}
                      onChange={(e) => setBatchTitle(e.target.value)}
                      placeholder="e.g. Cold Brew 18h Steep"
                      required
                    />
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="batch-treatment">Treatment</Label>
                      <select
                        id="batch-treatment"
                        value={batchTreatment}
                        onChange={(e) => setBatchTreatment(e.target.value as Treatment)}
                        className="flex h-9 w-full rounded-md border border-input bg-card px-3 text-[13px] text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <option value="wild">WILD (visual-led, no copy)</option>
                        <option value="headline">HEADLINE (exact approved copy)</option>
                      </select>
                    </div>

                    {!isLiveConnected && (
                      <div className="space-y-1.5">
                        <Label htmlFor="batch-preset">Batch size</Label>
                        <select
                          id="batch-preset"
                          value={batchPreset}
                          onChange={(e) =>
                            setBatchPreset(e.target.value as "focused" | "standard" | "expanded")
                          }
                          className="flex h-9 w-full rounded-md border border-input bg-card px-3 text-[13px] text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <option value="focused">Focused (1 direction x 2 drafts)</option>
                          <option value="standard">Standard (3 directions x 2 drafts)</option>
                          <option value="expanded">Expanded (5 directions x 2 drafts)</option>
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
                      className="flex h-9 w-full rounded-md border border-input bg-card px-3 text-[13px] text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {brandProducts.length === 0 ? (
                        <option value="">Add a product to {selectedBrand?.name ?? "this brand"} first</option>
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
                    <Button type="submit" variant="primary" size="default" leadingIcon={Sparkles}>
                      Create draft batch
                    </Button>
                  </div>
                </form>
              </DialogContent>
            </Dialog>
          </section>
        )}

        {/* BRANDS TAB */}
        {tab === "brands" && (
          <section aria-label="Brand Brain and Truth" className="space-y-6">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <p className="text-[12px] font-semibold uppercase tracking-[0.08em] text-[#3659CF]">
                  Brand Brain
                </p>
                <h1 className="mt-1 text-2xl font-semibold tracking-[-0.025em]">
                  {selectedBrand ? selectedBrand.name : "Brands and product truth"}
                </h1>
              </div>
              {selectedBrand && (
                <p className="text-[13px] text-muted-foreground">
                  {brandProducts.length} products · {brandFacts.filter((f) => f.verified).length} verified facts · {brandVisualRefs.filter((r) => r.status === "verified").length} packshots
                </p>
              )}
            </div>

            {/* Production Readiness Gate (Blueprint Sec 5.2) */}
            {selectedBrand && (
              <div className="rounded-2xl border border-border bg-card p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[13px] font-semibold text-foreground">
                    Production readiness checklist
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
                      ? "Ready to produce"
                      : "Setup incomplete"}
                  </Badge>
                </div>
                <div className="mt-3 grid gap-2 sm:grid-cols-4 text-[12px]">
                  {[
                    ["Brand profile", Boolean(selectedBrand)],
                    ["At least 1 product", brandProducts.length > 0],
                    ["Verified packshot", hasVerifiedPackshot],
                    ["Verified product claim", brandFacts.some((f) => f.verified)],
                  ].map(([label, ok]) => (
                    <div
                      key={String(label)}
                      className="flex items-center gap-2 rounded-lg border border-border bg-background/60 px-3 py-2"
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
                <div className="rounded-2xl border border-border bg-card p-4">
                  <h2 className="text-[13px] font-semibold text-foreground">Active brands</h2>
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
                        placeholder="e.g. Matcha Works"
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
                  <div className="rounded-2xl border border-dashed border-border bg-card/50 p-10 text-center text-[13px] text-muted-foreground">
                    Create your first brand to store products and verified claims.
                  </div>
                ) : (
                  <Tabs
                    value={brandSubTab}
                    onValueChange={(v) => setBrandSubTab(v as "truth" | "visuals" | "search")}
                    className="min-w-0 space-y-4"
                  >
                    <TabsList className="w-full justify-start overflow-x-auto">
                      <TabsTrigger value="truth">Products &amp; Facts</TabsTrigger>
                      <TabsTrigger value="visuals">
                        Visual Library ({brandVisualRefs.length})
                      </TabsTrigger>
                      <TabsTrigger value="search">Search</TabsTrigger>
                    </TabsList>

                    <TabsContent value="truth" className="min-w-0 space-y-6">
                      {/* Products */}
                      <div className="min-w-0 rounded-2xl border border-border bg-card p-5 space-y-4">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <h2 className="truncate text-[15px] font-semibold">
                              Products ({selectedBrand.name})
                            </h2>
                            <p className="text-[12px] text-muted-foreground">
                              Authoritative product records linked to creative briefs.
                            </p>
                          </div>
                          <Badge variant="solid" size="compact" color="gray" className="shrink-0">
                            {brandProducts.length} products
                          </Badge>
                        </div>

                        <div className="divide-y divide-border rounded-lg border border-border">
                          {brandProducts.length === 0 ? (
                            <p className="p-4 text-[13px] text-muted-foreground">
                              No products added yet.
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
                                    className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] text-[#3659CF] hover:underline"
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
                            placeholder="Add product name..."
                            required
                          />
                          <Button type="submit" variant="secondary" size="default" leadingIcon={Plus} className="shrink-0">
                            Add
                          </Button>
                        </form>
                      </div>

                      {/* Verified Facts */}
                      <div className="min-w-0 rounded-2xl border border-border bg-card p-5 space-y-4">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <h2 className="text-[15px] font-semibold">Verified product facts</h2>
                            <p className="text-[12px] text-muted-foreground">
                              Claims with an HTTPS source URL are marked verified. Unsourced claims stay flagged.
                            </p>
                          </div>
                          <Badge variant="solid" size="compact" color="green" className="shrink-0">
                            {brandFacts.filter((f) => f.verified).length} verified
                          </Badge>
                        </div>

                        <div className="divide-y divide-border rounded-lg border border-border">
                          {brandFacts.length === 0 ? (
                            <p className="p-4 text-[13px] text-muted-foreground">
                              No claims recorded yet.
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
                                      className="inline-flex max-w-full items-center gap-1 break-all font-mono text-[11px] text-muted-foreground hover:text-[#3659CF]"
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
                              placeholder="Claim (e.g. Zero refined sugar, 140 kcal)"
                              required
                            />
                          </div>
                          <div className="min-w-0 sm:col-span-4">
                            <Input
                              value={factUrl}
                              onChange={(e) => setFactUrl(e.target.value)}
                              placeholder="https://source-url (optional)"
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
                      <div className="min-w-0 rounded-2xl border border-border bg-card p-5 space-y-4">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <h2 className="text-[15px] font-semibold">Visual reference library</h2>
                            <p className="text-[12px] text-muted-foreground">
                              Authoritative packshots and logos used to verify packaging accuracy.
                            </p>
                          </div>
                          <Badge variant="solid" size="compact" color="blue" className="shrink-0">
                            {brandVisualRefs.filter((r) => r.status === "verified").length} verified
                          </Badge>
                        </div>

                        <div className="divide-y divide-border rounded-lg border border-border">
                          {brandVisualRefs.length === 0 ? (
                            <p className="p-4 text-[13px] text-muted-foreground">
                              No visual references uploaded yet.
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
                                    {r.kind} {r.dimensions ? `· ${r.dimensions}` : ""}
                                  </p>
                                </div>
                                <Badge
                                  variant="dot"
                                  size="compact"
                                  color={r.status === "verified" ? "green" : r.status === "rejected" ? "red" : "amber"}
                                  className="w-fit shrink-0"
                                >
                                  {r.status}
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
                              placeholder="Label (e.g. Bottle Front Packshot)"
                              required
                            />
                          </div>
                          <div className="min-w-0 sm:col-span-3">
                            <select
                              value={refProductId}
                              onChange={(e) => setRefProductId(e.target.value)}
                              aria-label="Target product for visual reference"
                              className="h-9 w-full min-w-0 rounded-lg border border-input bg-card px-2.5 text-[13px]"
                            >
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
                              aria-label="Visual reference type"
                              className="h-9 w-full min-w-0 rounded-lg border border-input bg-card px-2.5 text-[13px]"
                            >
                              <option value="product_lock">Product lock</option>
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
                              Upload reference
                            </Button>
                          </div>
                        </form>
                      </div>
                    </TabsContent>

                    <TabsContent value="search" className="min-w-0">
                      <div className="min-w-0 rounded-2xl border border-border bg-card p-5 space-y-4">
                        <div>
                          <h2 className="text-[15px] font-semibold">Search Brand Brain</h2>
                          <p className="text-[12px] text-muted-foreground">
                            Search across brands, products, verified claims, and visual references.
                          </p>
                        </div>
                        <form onSubmit={(e) => void handleWorkspaceSearch(e)} className="flex min-w-0 gap-2">
                          <Input
                            dir="auto"
                            className="min-w-0 flex-1"
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            placeholder="Search claims, products, packshots..."
                          />
                          <Button type="submit" variant="secondary" size="default" className="shrink-0">
                            Search
                          </Button>
                        </form>
                        {searchHits.length > 0 && (
                          <div className="divide-y divide-border rounded-lg border border-border">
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
                                  {h.entityType}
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
              <p className="font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground">
                Client Handoff & Portability
              </p>
              <div className="mt-1 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
                <h1 className="text-2xl font-semibold tracking-[-0.025em]">
                  Review links and export packs
                </h1>
                {batches.length > 0 && (
                  <div className="flex items-center gap-2">
                    <Label htmlFor="share-batch-select" className="text-[12px] text-muted-foreground">
                      Target batch
                    </Label>
                    <select
                      id="share-batch-select"
                      value={selectedBatchId || batches[0]?.id || ""}
                      onChange={(e) => setSelectedBatchId(e.target.value)}
                      className="h-8 rounded-md border border-input bg-card px-2.5 text-[12px] text-foreground shadow-xs"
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
              <div className="rounded-xl border border-border bg-card p-5 space-y-4">
                <div>
                  <h2 className="text-[15px] font-semibold">Revocable client review links</h2>
                  <p className="text-[13px] text-muted-foreground">
                    Clients view only approved batch creatives. Prompts, provider keys, and internal notes stay hidden.
                  </p>
                </div>

                <form onSubmit={(e) => void handleCreateShare(e)} className="flex gap-2">
                  <Input
                    value={shareLabel}
                    onChange={(e) => setShareLabel(e.target.value)}
                    placeholder="e.g. Q4 Client Review (Kopi Lab)"
                    required
                  />
                  <Button type="submit" variant="primary" size="default" leadingIcon={Link2}>
                    Create link
                  </Button>
                </form>

                <div className="divide-y divide-border rounded-lg border border-border">
                  {shares.length === 0 ? (
                    <p className="p-4 text-[13px] text-muted-foreground">
                      No review links created yet.
                    </p>
                  ) : (
                    shares.map((s) => (
                      <div key={s.id} className="flex items-center justify-between gap-3 p-3.5">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <p className="truncate text-[13px] font-medium">{s.label}</p>
                            <Badge
                              variant="dot"
                              size="compact"
                              color={s.status === "active" ? "green" : "gray"}
                            >
                              {s.status}
                            </Badge>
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
                              Revoke
                            </Button>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* Exports */}
              <div className="rounded-xl border border-border bg-card p-5 space-y-4">
                <div>
                  <h2 className="text-[15px] font-semibold">Zero-secret export packs</h2>
                  <p className="text-[13px] text-muted-foreground">
                    Export an organisation snapshot or approved batch pack to SSE-KMS S3 with a 5-minute presigned URL.
                  </p>
                </div>

                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="primary"
                    size="default"
                    leadingIcon={Download}
                    onClick={() => void handleCreateExport("batch_pack")}
                  >
                    Export batch pack
                  </Button>
                  <Button
                    variant="secondary"
                    size="default"
                    leadingIcon={Download}
                    onClick={() => void handleCreateExport("org_snapshot")}
                  >
                    Export org snapshot
                  </Button>
                </div>

                <div className="divide-y divide-border rounded-lg border border-border">
                  {exportsList.length === 0 ? (
                    <p className="p-4 text-[13px] text-muted-foreground">
                      No exports generated yet.
                    </p>
                  ) : (
                    exportsList.map((ex) => (
                      <div key={ex.id} className="flex items-center justify-between gap-3 p-3.5">
                        <div>
                          <p className="text-[13px] font-medium">
                            {ex.scope === "batch_pack" ? "Batch pack" : "Organisation snapshot"}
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
              <p className="font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground">
                Security, BYOK & Remote MCP
              </p>
              <h1 className="mt-1 text-2xl font-semibold tracking-[-0.025em]">
                Provider vault and agent access
              </h1>
            </div>

            <div className="grid gap-6 lg:grid-cols-2">
              {/* BYOK Vault */}
              <div className="min-w-0 rounded-xl border border-border bg-card p-5 space-y-5">
                <div>
                  <h2 className="text-[15px] font-semibold">BYOK provider vault (KMS envelope)</h2>
                  <p className="text-[13px] text-muted-foreground">
                    Keys are write-only, encrypted with AWS KMS + AES-GCM AAD, and never returned to browsers or MCP agents.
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
                        placeholder="fal_key_..."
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
                        placeholder="par_key_..."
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

                <div className="divide-y divide-border rounded-lg border border-border">
                  {byok.length === 0 ? (
                    <p className="p-3.5 text-[13px] text-muted-foreground">
                      No provider keys stored yet.
                    </p>
                  ) : (
                    byok.map((k) => (
                      <div key={k.provider} className="flex items-center justify-between p-3.5">
                        <div>
                          <p className="text-[13px] font-medium uppercase">{k.provider}</p>
                          <p className="font-mono text-[11px] text-muted-foreground">
                            {k.keyHint} · updated {k.updatedAt}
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
              <div className="min-w-0 rounded-xl border border-border bg-card p-5 space-y-5">
                <div>
                  <h2 className="text-[15px] font-semibold">Remote MCP agent grants</h2>
                  <p className="text-[13px] text-muted-foreground">
                    Authorise Claude, ChatGPT, Codex, or Devin via Cognito OAuth 2.1 CIMD. Revoke instantly at any time.
                  </p>
                </div>

                <form onSubmit={(e) => void handleAddGrant(e)} className="space-y-2.5">
                  <Label htmlFor="grant-url">Client metadata URL (HTTPS)</Label>
                  <Input
                    id="grant-url"
                    value={grantUrl}
                    onChange={(e) => setGrantUrl(e.target.value)}
                    placeholder="https://claude.ai/oauth/client.json"
                    required
                  />
                  <div className="flex min-w-0 gap-2">
                    <select
                      aria-label="Agent scope"
                      value={grantScope}
                      onChange={(e) =>
                        setGrantScope(e.target.value as "owner_equivalent" | "read_only")
                      }
                      className="flex h-9 min-w-0 flex-1 rounded-md border border-input bg-card px-3 text-[13px] text-foreground shadow-xs"
                    >
                      <option value="owner_equivalent">Owner-equivalent</option>
                      <option value="read_only">Read-only</option>
                    </select>
                    <Button type="submit" variant="primary" size="default" className="shrink-0">
                      Authorise
                    </Button>
                  </div>
                </form>

                <div className="divide-y divide-border rounded-lg border border-border">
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
                            {g.status}
                          </Badge>
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {g.scopeMode}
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
                          Revoke
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Audit Trail */}
            <div className="min-w-0 rounded-xl border border-border bg-card p-5 space-y-3">
              <h2 className="text-[15px] font-semibold">Audit trail</h2>
              <div className="divide-y divide-border rounded-lg border border-border font-mono text-[12px]">
                {audits.slice(0, 12).map((ev) => (
                  <div key={ev.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
                      <span className="font-semibold text-foreground">{ev.action}</span>
                      <span className="break-all text-muted-foreground">{ev.target}</span>
                    </div>
                    <span className="shrink-0 text-[11px] text-muted-foreground">{ev.at}</span>
                  </div>
                ))}
              </div>
            </div>
          </section>
        )}
      </main>

      {/* Radix Dialog Lightbox Inspector */}
      <Dialog
        open={Boolean(lightboxCreative)}
        onOpenChange={(open) => {
          if (!open) setLightboxCreativeId(null);
        }}
      >
        <DialogContent className="max-w-4xl overflow-hidden p-0 sm:max-w-4xl">
          {lightboxCreative && (
            <div className="grid max-h-[88dvh] overflow-y-auto md:grid-cols-12">
              {/* Artwork Canvas */}
              <div className="flex items-center justify-center bg-[#111211] p-6 md:col-span-7">
                <div className="aspect-[4/5] w-full max-w-[380px] overflow-hidden rounded-lg border border-white/10">
                  {!brokenMedia[lightboxCreative.id] && mediaUrls[lightboxCreative.id] ? (
                    <img
                      src={mediaUrls[lightboxCreative.id]}
                      alt={lightboxCreative.title}
                      className="h-full w-full object-cover"
                      onError={() =>
                        setBrokenMedia((prev) => ({ ...prev, [lightboxCreative.id]: true }))
                      }
                    />
                  ) : isLiveConnected ? (
                    <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[#161716] p-6 text-center text-[#F5F3EE]">
                      <span className="rounded-full bg-white/10 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em]">
                        {lightboxCreative.treatment} · {lightboxCreative.stage}
                      </span>
                      <p className="text-[15px] font-semibold">Live artwork unavailable</p>
                      <p className="text-[12px] text-[#B5B2AA]">
                        Queue a live render or wait for the image to finish before approving.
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
                    <DialogTitle dir="auto" className="text-lg font-semibold tracking-[-0.02em]">
                      {lightboxCreative.title}
                    </DialogTitle>
                    <DialogDescription className="font-mono text-[12px]">
                      {lightboxCreative.treatment.toUpperCase()} · {lightboxCreative.stage.toUpperCase()} ·{" "}
                      {lightboxCreative.width} × {lightboxCreative.height}
                    </DialogDescription>
                  </DialogHeader>

                  {authStatusNote && (
                    <Banner status="warning" onDismiss={() => setAuthStatusNote(null)}>
                      <BannerDescription>{authStatusNote}</BannerDescription>
                    </Banner>
                  )}

                  <div className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/40 p-3.5 text-[12px]">
                    <div>
                      <p className="text-muted-foreground">Production</p>
                      <p className="mt-0.5 font-medium capitalize">
                        {lightboxCreative.productionState.replace("_", " ")}
                      </p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">Pixel QA</p>
                      <p className="mt-0.5 font-medium uppercase">{lightboxCreative.qaStatus}</p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">Approval</p>
                      <p className="mt-0.5 font-medium capitalize">
                        {lightboxCreative.approvalState.replace("_", " ")}
                      </p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">APCA Contrast</p>
                      <p className="mt-0.5 font-mono font-medium">
                        {lightboxCreative.apcaLc ? `Lc ${lightboxCreative.apcaLc.toFixed(1)}` : "N/A"}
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
                        {mediaUrls[lightboxCreative.id] ? "Re-render creative" : "Queue live render"}
                      </Button>
                    )}

                  {!isLiveConnected && (
                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        variant="secondary"
                        size="default"
                        onClick={() => handleRunQa(lightboxCreative.id, true)}
                      >
                        Simulate QA pass
                      </Button>
                      <Button
                        variant="secondary"
                        size="default"
                        onClick={() => handleRunQa(lightboxCreative.id, false)}
                      >
                        Simulate QA fail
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
                      Request edit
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
                        ? "Promoted to 1536 × 1920 final"
                        : "Promote to 1536 × 1920 final"}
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
