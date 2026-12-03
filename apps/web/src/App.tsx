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
import { PAPA_TOKENS } from "@papa/ui";
import {
  clearStoredAccessToken,
  completeCognitoPkceCallback,
  getStoredAccessToken,
  PapaApiClient,
  readLiveAuthConfig,
  startCognitoPkceLogin,
} from "./lib/api-client.js";

type TabId = "studio" | "brands" | "shares" | "settings";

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

export function App() {
  const [tab, setTab] = useState<TabId>("studio");
  const [creatives, setCreatives] = useState<CreativeItem[]>([
    {
      id: "c-1",
      title: "Morning Pour — Cold Brew",
      treatment: "headline",
      stage: "draft",
      width: OUTPUT_TARGETS.draft.width,
      height: OUTPUT_TARGETS.draft.height,
      productionState: "review_ready",
      qaStatus: "pass",
      approvalState: "pending",
      apcaLc: 78.4,
    },
  ]);
  const [batchTitle, setBatchTitle] = useState("");
  const [batchTreatment, setBatchTreatment] = useState<Treatment>("wild");
  const [batchProductId, setBatchProductId] = useState("p-1");
  const [batches, setBatches] = useState<Array<{ id: string; title: string }>>([]);
  const [selectedBatchId, setSelectedBatchId] = useState("");
  const [lightboxCreativeId, setLightboxCreativeId] = useState<string | null>(null);
  const [mediaUrls, setMediaUrls] = useState<Record<string, string>>({});
  const [showNewDraft, setShowNewDraft] = useState(false);
  const [brands, setBrands] = useState<BrandItem[]>([
    { id: "b-1", name: "Kopi Lab", slug: "kopi-lab" },
  ]);
  const [products, setProducts] = useState<ProductItem[]>([
    { id: "p-1", brandId: "b-1", name: "Cold Brew Concentrate", productUrl: "https://example.com/cold-brew" },
  ]);
  const [facts, setFacts] = useState<FactItem[]>([
    {
      id: "f-1",
      brandId: "b-1",
      claim: "Steeped 18 hours in small batches with single-origin Arabica.",
      sourceUrl: "https://example.com/cold-brew",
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
  const lightboxCloseRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!lightboxCreativeId) return;
    lightboxCloseRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightboxCreativeId(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxCreativeId]);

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
          const created = await api.createOrg("My Studio", `studio-${Math.random().toString(36).slice(2, 8)}`);
          firstOrgId = created.org.id;
        }
        if (isStale()) return;
        setActiveOrgId(firstOrgId);
        const [brandRes, prodRes, batchRes, creativeRes, shareRes, exportRes, byokRes, grantRes, auditRes] =
          await Promise.allSettled([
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
            setProductBrandId(brandRes.value.brands[0]!.id);
            setFactBrandId(brandRes.value.brands[0]!.id);
            const factResults = await Promise.allSettled(
              brandRes.value.brands.map((b) => api.listFacts(firstOrgId, b.id)),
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
          } else {
            setFacts([]);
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
          setCreatives(
            creativeRes.value.creatives.map((c) => ({
              id: c.id,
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
          setAuthStatusNote("Live API session expired — sign in again.");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [liveConfig]);

  const [brandName, setBrandName] = useState("");
  const [productName, setProductName] = useState("");
  const [productBrandId, setProductBrandId] = useState("b-1");
  const [factBrandId, setFactBrandId] = useState("b-1");
  const [factClaim, setFactClaim] = useState("");
  const [factUrl, setFactUrl] = useState("");
  const [parallelKeyInput, setParallelKeyInput] = useState("");
  const [falKeyInput, setFalKeyInput] = useState("");
  const [grantUrl, setGrantUrl] = useState("");
  const [grantScope, setGrantScope] = useState<"owner_equivalent" | "read_only">("owner_equivalent");

  function pushAudit(action: string, target: string) {
    setAudits((prev) => [{ id: `a-${Date.now()}`, action, target, at: new Date().toLocaleTimeString() }, ...prev]);
  }

  async function handleCreateCreative(e: FormEvent) {
    e.preventDefault();
    const title = batchTitle.trim();
    if (title.length < 2) return;
    const sid = authSessionRef.current;
    if (liveConfig) {
      if (!accessToken || !activeOrgId) {
        setAuthStatusNote("Sign in with Cognito to create a live creative batch.");
        return;
      }
      const targetProduct =
        products.find((p) => p.id === batchProductId && brands.some((b) => b.id === p.brandId)) ??
        products.find((p) => brands.some((b) => b.id === p.brandId));
      if (!targetProduct) {
        setAuthStatusNote("Create a brand and product in Brands & Truth before queueing a live draft.");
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
          setAuthStatusNote("Draft saved. Add a fal.ai key in BYOK Vault and click Queue Render to render.");
        }
        if (authSessionRef.current !== sid) return;
        setBatches((prev) => [{ id: res.batch.id, title: res.batch.title }, ...prev]);
        setSelectedBatchId(res.batch.id);
        setCreatives((prev) => [
          {
            id: res.draft.id,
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
    const item: CreativeItem = {
      id: `c-${Date.now()}`,
      title,
      treatment: batchTreatment,
      stage: "draft",
      width: OUTPUT_TARGETS.draft.width,
      height: OUTPUT_TARGETS.draft.height,
      productionState: "review_ready",
      qaStatus: "pending",
      approvalState: "pending",
    };
    setCreatives((prev) => [item, ...prev]);
    setBatchTitle("");
    setShowNewDraft(false);
    pushAudit("batch.create", `${title} (${batchTreatment})`);
  }

  function handleRunQa(id: string, pass: boolean) {
    // In live mode, QA results are written exclusively by the deterministic pixel Lambda worker.
    if (liveConfig && accessToken && activeOrgId) return;
    setCreatives((prev) =>
      prev.map((c) => (c.id === id ? { ...c, qaStatus: pass ? "pass" : "fail", apcaLc: pass ? 74.2 : 28.0 } : c)),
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
      setCreatives(
        creativeRes.creatives.map((c) => ({
          id: c.id,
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
      setCreatives((prev) => prev.map((c) => (c.id === id ? { ...c, productionState: "queued" } : c)));
      pushAudit("creative.render_queued", id);
    } catch {
      if (authSessionRef.current === sid) {
        setAuthStatusNote("Save a fal.ai BYOK key in BYOK Vault before queueing a live render.");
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
        if (authSessionRef.current === sid) setAuthStatusNote("Could not update approval state against live API.");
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
          setAuthStatusNote("Final promoted; click Queue Render once a fal.ai key is saved.");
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
        if (authSessionRef.current === sid) setAuthStatusNote("Could not promote final creative against live API.");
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
        setAuthStatusNote("Create a live batch in Creative Studio before exporting a batch pack.");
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
    setProductBrandId(id);
    setFactBrandId(id);
    setBrandName("");
    pushAudit("brand.create", `${name} (${slug})`);
  }

  async function handleAddProduct(e: FormEvent) {
    e.preventDefault();
    const name = productName.trim();
    if (name.length < 2 || !productBrandId) return;
    const sid = authSessionRef.current;
    let id = `p-${Date.now()}`;
    if (liveConfig) {
      if (!accessToken || !activeOrgId) {
        setAuthStatusNote("Sign in with Cognito to save products.");
        return;
      }
      try {
        const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
        const res = await api.createProduct(activeOrgId, productBrandId, name, slugify(name) || `prod-${Date.now()}`);
        if (authSessionRef.current !== sid) return;
        id = res.product.id;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Could not create product against live API.");
        return;
      }
    }
    setProducts((prev) => [{ id, brandId: productBrandId, name }, ...prev]);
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
    if (claim.length < 3 || !factBrandId) return;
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
        const res = await api.addFact(activeOrgId, factBrandId, claim, sourceUrl);
        if (authSessionRef.current !== sid) return;
        id = res.fact.id;
        verified = res.fact.verified;
        sourceUrl = res.fact.sourceUrl ?? undefined;
      } catch {
        if (authSessionRef.current === sid) setAuthStatusNote("Could not save brand fact against live API.");
        return;
      }
    }
    setFacts((prev) => [
      { id, brandId: factBrandId, claim, sourceUrl, verified },
      ...prev,
    ]);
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
    setGrants((prev) => [
      { id, clientIdUrl: url, scopeMode: grantScope, status: "active" },
      ...prev,
    ]);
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

  const cardStyle = {
    paddingBottom: "32px",
    borderBottom: `1px solid ${PAPA_TOKENS.colors.stone}`,
  };

  const inputStyle = {
    width: "100%",
    padding: "11px 14px",
    borderRadius: "10px",
    border: `1px solid ${PAPA_TOKENS.colors.stoneStrong}`,
    background: PAPA_TOKENS.colors.surface,
    color: PAPA_TOKENS.colors.deepInk,
    fontFamily: PAPA_TOKENS.typography.fontFamily,
    fontSize: "0.92rem",
  };

  const primaryBtnStyle = {
    background: PAPA_TOKENS.colors.signalCobalt,
    color: "#FFFFFF",
    border: "none",
    borderRadius: "10px",
    padding: "10px 18px",
    fontWeight: 600,
    fontSize: "0.9rem",
    cursor: "pointer",
    fontFamily: PAPA_TOKENS.typography.fontFamily,
  };

  async function handleOpenLightbox(creativeId: string) {
    setLightboxCreativeId(creativeId);
    if (!liveConfig || !accessToken || !activeOrgId) return;
    const sid = authSessionRef.current;
    try {
      const api = new PapaApiClient(liveConfig.apiUrl, accessToken);
      const res = await api.getCreativeMedia(activeOrgId, creativeId);
      if (authSessionRef.current !== sid) return;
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

  const lightboxCreative = lightboxCreativeId
    ? creatives.find((item) => item.id === lightboxCreativeId) ?? null
    : null;

  return (
    <div className="studio-shell">
      <header className="studio-topbar">
        <div className="studio-topbar-inner">
          <div className="studio-left">
            <span className="studio-wordmark">
              <svg width="24" height="24" viewBox="0 0 64 64" fill="none" aria-hidden="true">
                <rect x="12" y="8" width="12" height="48" fill="#F5F3EE" />
                <path d="M29 8H37.5C46.6127 8 54 15.3873 54 24.5C54 33.6127 46.6127 41 37.5 41H29V29.5H37C40.0376 29.5 42.5 27.2614 42.5 24.5C42.5 21.7386 40.0376 19.5 37 19.5H29V8Z" fill="#F5F3EE" />
                <circle cx="46.5" cy="49.5" r="6.5" fill="#3659CF" />
              </svg>
              <span>
                Papa<span className="studio-wordmark-dot">.</span>
              </span>
            </span>

            <nav className="studio-nav" aria-label="Workspace sections">
              {(
                [
                  ["studio", "Studio"],
                  ["brands", "Brands"],
                  ["shares", "Shares"],
                  ["settings", "Settings"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setTab(id)}
                  className={tab === id ? "studio-tab studio-tab--active" : "studio-tab"}
                >
                  {label}
                </button>
              ))}
            </nav>
          </div>

          <div className="studio-right">
            <span className="studio-env-label">
              {liveConfig && accessToken ? "Live" : "Preview"}
            </span>
            {liveConfig && !accessToken && (
              <button
                type="button"
                onClick={() => void startCognitoPkceLogin(liveConfig)}
                className="btn-chalk-sm"
              >
                Sign in
              </button>
            )}
            {liveConfig && accessToken && (
              <button
                type="button"
                onClick={() => {
                  authSessionRef.current += 1;
                  clearStoredAccessToken();
                  setAccessToken(null);
                  setActiveOrgId(null);
                  setBrands([]);
                  setProducts([]);
                  setFacts([]);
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
                }}
                style={{
                  background: "transparent",
                  color: "#F5F3EE",
                  border: "1px solid rgba(245, 243, 238, 0.24)",
                  borderRadius: "9px",
                  padding: "7px 13px",
                  fontSize: "0.86rem",
                  fontWeight: 500,
                  cursor: "pointer",
                }}
              >
                Sign out
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="studio-main">
        {authStatusNote && (
          <div role="status" className="studio-banner">
            {authStatusNote}
          </div>
        )}

        {tab === "studio" && (
          <section style={{ display: "grid", gap: "28px" }}>
            <div className="toolbar">
              <div>
                <h1>Studio</h1>
                <p className="muted">
                  {creatives.length} {creatives.length === 1 ? "creative" : "creatives"} · 4:5
                  standard
                </p>
              </div>
              <div className="toolbar-actions">
                {liveConfig && accessToken && activeOrgId && (
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => void refreshLiveCreatives()}
                  >
                    Refresh
                  </button>
                )}
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => setShowNewDraft((open) => !open)}
                >
                  {showNewDraft ? "Close" : "+ New draft"}
                </button>
              </div>
            </div>

            {showNewDraft && (
              <form
                onSubmit={(e) => {
                  void handleCreateCreative(e);
                }}
                className="drawer-form"
              >
                {products.length === 0 ? (
                  <div className="empty-state" style={{ padding: "8px 0" }}>
                    <p>Add a brand and product first before creating a draft.</p>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => {
                        setShowNewDraft(false);
                        setTab("brands");
                      }}
                    >
                      Go to Brands
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="form-grid">
                      <input
                        id="batch-title"
                        name="batchTitle"
                        aria-label="Batch title"
                        placeholder="Concept title (e.g. Ice Glass Condensation)"
                        value={batchTitle}
                        onChange={(e) => setBatchTitle(e.target.value)}
                        className="studio-input"
                      />
                      <select
                        id="batch-treatment"
                        name="batchTreatment"
                        aria-label="Treatment"
                        value={batchTreatment}
                        onChange={(e) => setBatchTreatment(e.target.value as Treatment)}
                        className="studio-input"
                      >
                        <option value="wild">WILD — pure visual</option>
                        <option value="headline">HEADLINE — APCA Lc ≥ 40</option>
                      </select>
                      <select
                        id="batch-product"
                        name="batchProductId"
                        aria-label="Product"
                        value={batchProductId}
                        onChange={(e) => setBatchProductId(e.target.value)}
                        className="studio-input"
                      >
                        {products.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <button type="submit" className="btn-ink">
                        Create 1024 × 1280 draft
                      </button>
                    </div>
                  </>
                )}
              </form>
            )}

            {creatives.length === 0 ? (
              <div className="empty-state">
                <p>No creatives yet. Start with a 1024 × 1280 draft.</p>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => setShowNewDraft(true)}
                >
                  + New draft
                </button>
              </div>
            ) : (
              <div className="creative-grid">
                {creatives.map((c) => {
                  const previewUrl = mediaUrls[c.id];
                  return (
                    <article key={c.id} className="creative-item">
                      <div
                        role="button"
                        tabIndex={0}
                        aria-label={`Inspect ${c.title}`}
                        onClick={() => void handleOpenLightbox(c.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            void handleOpenLightbox(c.id);
                          }
                        }}
                        className={
                          c.treatment === "wild"
                            ? "creative-stage creative-stage--wild"
                            : "creative-stage"
                        }
                      >
                        {previewUrl ? (
                          <img src={previewUrl} alt={c.title} />
                        ) : (
                          <>
                            <div className="stage-meta">
                              <span>{c.treatment}</span>
                              <span>
                                {c.width}×{c.height}
                              </span>
                            </div>
                            <div className="stage-title">{c.title}</div>
                            <div className="stage-meta">
                              <span>{c.stage}</span>
                              <span>
                                {typeof c.apcaLc === "number"
                                  ? `Lc ${c.apcaLc}`
                                  : c.productionState}
                              </span>
                            </div>
                          </>
                        )}
                      </div>

                      <div className="creative-caption">
                        <div className="creative-caption-row">
                          <strong style={{ fontSize: "0.95rem", overflowWrap: "anywhere" }}>
                            {c.title}
                          </strong>
                          <span className="creative-status">{c.approvalState}</span>
                        </div>
                        <span className="creative-status">
                          {c.productionState} · QA {c.qaStatus}
                          {typeof c.apcaLc === "number" ? ` · Lc ${c.apcaLc}` : ""}
                        </span>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {tab === "brands" && (
          <section style={{ display: "grid", gap: "16px" }}>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
                gap: "16px",
              }}
            >
              <form onSubmit={handleAddBrand} style={{ ...cardStyle, display: "grid", gap: "10px" }}>
                <h2 style={{ margin: 0, fontSize: "1.05rem" }}>Add Brand</h2>
                <input
                  aria-label="Brand name"
                  placeholder="Brand name (e.g. Matcha Works)"
                  value={brandName}
                  onChange={(e) => setBrandName(e.target.value)}
                  style={inputStyle}
                />
                <button type="submit" style={primaryBtnStyle}>
                  Create Brand
                </button>
              </form>

              <form onSubmit={handleAddProduct} style={{ ...cardStyle, display: "grid", gap: "10px" }}>
                <h2 style={{ margin: 0, fontSize: "1.05rem" }}>Add Product</h2>
                <select
                  aria-label="Product brand"
                  value={productBrandId}
                  onChange={(e) => setProductBrandId(e.target.value)}
                  style={inputStyle}
                >
                  {brands.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
                <input
                  aria-label="Product name"
                  placeholder="Product name (e.g. Ceremonial Tin 30g)"
                  value={productName}
                  onChange={(e) => setProductName(e.target.value)}
                  style={inputStyle}
                />
                <button type="submit" style={primaryBtnStyle}>
                  Create Product
                </button>
              </form>
            </div>

            <form onSubmit={handleAddFact} style={{ ...cardStyle, display: "grid", gap: "10px" }}>
              <h2 style={{ margin: 0, fontSize: "1.05rem" }}>Record Brand Truth Fact</h2>
              <select
                aria-label="Fact brand"
                value={factBrandId}
                onChange={(e) => setFactBrandId(e.target.value)}
                style={inputStyle}
              >
                {brands.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
              <input
                aria-label="Fact claim"
                placeholder="Verified claim (e.g. Zero added sugar, stone-ground in Uji)"
                value={factClaim}
                onChange={(e) => setFactClaim(e.target.value)}
                style={inputStyle}
              />
              <input
                aria-label="Source URL"
                placeholder="Source URL (required for Verified status)"
                value={factUrl}
                onChange={(e) => setFactUrl(e.target.value)}
                style={inputStyle}
              />
              <div>
                <button type="submit" style={primaryBtnStyle}>
                  Save Fact
                </button>
              </div>
            </form>

            <div style={{ ...cardStyle, display: "grid", gap: "12px" }}>
              <h2 style={{ margin: 0, fontSize: "1.05rem" }}>
                Active Registry ({brands.length} brands · {products.length} products · {facts.length} facts)
              </h2>
              {brands.map((b) => (
                <div
                  key={b.id}
                  style={{
                    borderTop: `1px solid ${PAPA_TOKENS.colors.stone}`,
                    paddingTop: "10px",
                    display: "grid",
                    gap: "6px",
                  }}
                >
                  <div>
                    <strong>{b.name}</strong>{" "}
                    <span style={{ color: PAPA_TOKENS.colors.mutedInk, fontSize: "0.85rem" }}>
                      /{b.slug}
                    </span>
                  </div>
                  <div style={{ fontSize: "0.88rem", color: PAPA_TOKENS.colors.mutedInk }}>
                    Products:{" "}
                    {products
                      .filter((p) => p.brandId === b.id)
                      .map((p) => p.name)
                      .join(", ") || "None yet"}
                  </div>
                  {facts
                    .filter((f) => f.brandId === b.id)
                    .map((f) => (
                      <div key={f.id} style={{ fontSize: "0.86rem" }}>
                        <span
                          style={{
                            fontWeight: 600,
                            color: f.verified ? PAPA_TOKENS.colors.signalCobalt : PAPA_TOKENS.colors.mutedInk,
                            marginRight: "6px",
                          }}
                        >
                          [{f.verified ? "Verified" : "Unverified"}]
                        </span>
                        {f.claim}
                      </div>
                    ))}
                </div>
              ))}
            </div>
          </section>
        )}

        {tab === "shares" && (
          <section style={{ display: "grid", gap: "16px" }}>
            <form onSubmit={handleCreateShare} style={{ ...cardStyle, display: "grid", gap: "10px" }}>
              <h2 style={{ margin: 0, fontSize: "1.05rem" }}>Client-Safe Review Links</h2>
              <p style={{ margin: 0, color: PAPA_TOKENS.colors.mutedInk, fontSize: "0.88rem" }}>
                Share links expose only approved batch titles and creative statuses — never internal prompts, BYOK keys, or audit logs.
              </p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                <input
                  id="share-label"
                  name="shareLabel"
                  aria-label="Share link label"
                  placeholder="Review round label (e.g. Client Review #1)"
                  value={shareLabel}
                  onChange={(e) => setShareLabel(e.target.value)}
                  style={{ ...inputStyle, flex: "1 1 220px", minWidth: 0 }}
                />
                <button type="submit" style={primaryBtnStyle}>
                  Create Review Link
                </button>
              </div>
              {shares.map((s) => (
                <div
                  key={s.id}
                  style={{
                    borderTop: `1px solid ${PAPA_TOKENS.colors.stone}`,
                    paddingTop: "10px",
                    display: "flex",
                    flexWrap: "wrap",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "8px",
                  }}
                >
                  <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                    <strong>{s.label}</strong>{" "}
                    <span style={{ fontSize: "0.82rem", color: PAPA_TOKENS.colors.mutedInk }}>
                      ({s.status}) · {s.reviewPath}
                    </span>
                  </div>
                  {s.status === "active" && (
                    <button
                      type="button"
                      onClick={() => handleRevokeShare(s.id)}
                      style={{
                        background: "transparent",
                        border: `1px solid ${PAPA_TOKENS.colors.stone}`,
                        borderRadius: "6px",
                        padding: "4px 10px",
                        cursor: "pointer",
                        color: PAPA_TOKENS.colors.deepInk,
                      }}
                    >
                      Revoke
                    </button>
                  )}
                </div>
              ))}
            </form>

            <div style={{ ...cardStyle, display: "grid", gap: "10px" }}>
              <h2 style={{ margin: 0, fontSize: "1.05rem" }}>Workspace Exports</h2>
              {batches.length > 0 && (
                <select
                  aria-label="Target batch for shares and exports"
                  value={selectedBatchId}
                  onChange={(e) => setSelectedBatchId(e.target.value)}
                  style={inputStyle}
                >
                  {batches.map((b) => (
                    <option key={b.id} value={b.id}>
                      Batch: {b.title}
                    </option>
                  ))}
                </select>
              )}
              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                <button type="button" onClick={() => handleCreateExport("org_snapshot")} style={primaryBtnStyle}>
                  Export Org Snapshot
                </button>
                <button
                  type="button"
                  onClick={() => handleCreateExport("batch_pack")}
                  style={{
                    background: "transparent",
                    border: `1px solid ${PAPA_TOKENS.colors.stone}`,
                    borderRadius: "8px",
                    padding: "8px 14px",
                    cursor: "pointer",
                    color: PAPA_TOKENS.colors.deepInk,
                  }}
                >
                  Export Batch Pack
                </button>
              </div>
              {exportsList.map((ex) => (
                <div
                  key={ex.id}
                  style={{
                    borderTop: `1px solid ${PAPA_TOKENS.colors.stone}`,
                    paddingTop: "8px",
                    display: "flex",
                    flexWrap: "wrap",
                    justifyContent: "space-between",
                    gap: "6px 12px",
                    fontSize: "0.86rem",
                  }}
                >
                  <span>{ex.scope}</span>
                  <span style={{ color: PAPA_TOKENS.colors.mutedInk }}>
                    {ex.status} · {ex.createdAt}
                    {liveConfig && accessToken && activeOrgId && /^[0-9a-f]{8}-/i.test(ex.id) && (
                      <>
                        {" · "}
                        <button
                          type="button"
                          onClick={() => void handleDownloadExport(ex.id)}
                          style={{
                            background: "transparent",
                            border: "none",
                            padding: 0,
                            color: PAPA_TOKENS.colors.signalCobalt,
                            cursor: "pointer",
                            textDecoration: "underline",
                            fontSize: "inherit",
                          }}
                        >
                          Download JSON
                        </button>
                      </>
                    )}
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}

        {tab === "settings" && (
          <section style={{ display: "grid", gap: "36px" }}>
            <div style={cardStyle}>
              <h2 style={{ margin: "0 0 6px", fontSize: "1.05rem" }}>Write-Only BYOK Provider Vault</h2>
              <p style={{ margin: "0 0 14px", color: PAPA_TOKENS.colors.mutedInk, fontSize: "0.9rem" }}>
                Keys are envelope-encrypted with AWS KMS bound to your organisation ID. Raw keys are never
                returned to the browser or MCP agents.
              </p>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
                  gap: "14px",
                }}
              >
                <div style={{ display: "grid", gap: "8px" }}>
                  <label htmlFor="parallel-key" style={{ fontWeight: 600, fontSize: "0.9rem" }}>
                    Parallel API Key (Research)
                  </label>
                  <input
                    id="parallel-key"
                    type="password"
                    placeholder="Paste Parallel API key"
                    value={parallelKeyInput}
                    onChange={(e) => setParallelKeyInput(e.target.value)}
                    style={inputStyle}
                  />
                  <button
                    type="button"
                    style={primaryBtnStyle}
                    onClick={() => handleSaveKey("parallel", parallelKeyInput, () => setParallelKeyInput(""))}
                  >
                    Save Parallel Key
                  </button>
                </div>

                <div style={{ display: "grid", gap: "8px" }}>
                  <label htmlFor="fal-key" style={{ fontWeight: 600, fontSize: "0.9rem" }}>
                    fal.ai API Key (Image Generation)
                  </label>
                  <input
                    id="fal-key"
                    type="password"
                    placeholder="Paste fal.ai API key"
                    value={falKeyInput}
                    onChange={(e) => setFalKeyInput(e.target.value)}
                    style={inputStyle}
                  />
                  <button
                    type="button"
                    style={primaryBtnStyle}
                    onClick={() => handleSaveKey("fal", falKeyInput, () => setFalKeyInput(""))}
                  >
                    Save fal.ai Key
                  </button>
                </div>
              </div>
            </div>

            <div style={{ ...cardStyle, display: "grid", gap: "10px" }}>
              <h3 style={{ margin: 0, fontSize: "1rem" }}>Configured Keys</h3>
              {byok.length === 0 ? (
                <p style={{ margin: 0, color: PAPA_TOKENS.colors.mutedInk, fontSize: "0.9rem" }}>
                  No provider keys configured yet.
                </p>
              ) : (
                byok.map((k) => (
                  <div
                    key={k.provider}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "10px",
                      borderTop: `1px solid ${PAPA_TOKENS.colors.stone}`,
                      paddingTop: "10px",
                    }}
                  >
                    <div>
                      <strong>{k.provider}</strong>{" "}
                      <span style={{ color: PAPA_TOKENS.colors.mutedInk }}>{k.keyHint}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDeleteKey(k.provider)}
                      style={{
                        background: "transparent",
                        border: `1px solid ${PAPA_TOKENS.colors.stone}`,
                        borderRadius: "6px",
                        padding: "5px 10px",
                        cursor: "pointer",
                        color: PAPA_TOKENS.colors.deepInk,
                      }}
                    >
                      Remove
                    </button>
                  </div>
                ))
              )}
            </div>
          </section>
        )}

        {tab === "settings" && (
          <section style={{ display: "grid", gap: "36px" }}>
            <form onSubmit={handleAddGrant} style={{ ...cardStyle, display: "grid", gap: "10px" }}>
              <h2 style={{ margin: 0, fontSize: "1.05rem" }}>Authorise Remote MCP Agent</h2>
              <input
                aria-label="Client ID URL"
                placeholder="https://client.example.com/oauth/client.json"
                value={grantUrl}
                onChange={(e) => setGrantUrl(e.target.value)}
                style={inputStyle}
              />
              <select
                aria-label="Grant scope"
                value={grantScope}
                onChange={(e) => setGrantScope(e.target.value as "owner_equivalent" | "read_only")}
                style={inputStyle}
              >
                <option value="owner_equivalent">owner_equivalent (single-org full production)</option>
                <option value="read_only">read_only (inspect brands & facts only)</option>
              </select>
              <div>
                <button type="submit" style={primaryBtnStyle}>
                  Approve Agent Grant
                </button>
              </div>
            </form>

            <div style={{ ...cardStyle, display: "grid", gap: "10px" }}>
              <h3 style={{ margin: 0, fontSize: "1rem" }}>Active & Revoked Grants</h3>
              {grants.map((g) => (
                <div
                  key={g.id}
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "10px",
                    borderTop: `1px solid ${PAPA_TOKENS.colors.stone}`,
                    paddingTop: "10px",
                  }}
                >
                  <div style={{ wordBreak: "break-all" }}>
                    <strong>{g.clientIdUrl}</strong>
                    <div style={{ fontSize: "0.84rem", color: PAPA_TOKENS.colors.mutedInk }}>
                      {g.scopeMode} · {g.status}
                    </div>
                  </div>
                  {g.status === "active" && (
                    <button
                      type="button"
                      onClick={() => handleRevokeGrant(g.id)}
                      style={{
                        background: "transparent",
                        border: `1px solid ${PAPA_TOKENS.colors.stone}`,
                        borderRadius: "6px",
                        padding: "5px 10px",
                        cursor: "pointer",
                        color: PAPA_TOKENS.colors.deepInk,
                      }}
                    >
                      Revoke
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}

        {tab === "settings" && (
          <section style={{ ...cardStyle, display: "grid", gap: "10px" }}>
            <h2 style={{ margin: 0, fontSize: "1.15rem" }}>Audit Trail</h2>
            {audits.map((a) => (
              <div
                key={a.id}
                className="list-row"
              >
                <div style={{ overflowWrap: "anywhere", minWidth: 0 }}>
                  <strong>{a.action}</strong> — {a.target}
                </div>
                <span className="muted" style={{ whiteSpace: "nowrap" }}>{a.at}</span>
              </div>
            ))}
          </section>
        )}
      </main>

      {lightboxCreative && (
        <div
          className="lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Inspect ${lightboxCreative.title}`}
          onClick={() => setLightboxCreativeId(null)}
        >
          <div className="lightbox-panel" onClick={(e) => e.stopPropagation()}>
            <div
              className={
                lightboxCreative.treatment === "wild"
                  ? "creative-stage creative-stage--wild"
                  : "creative-stage"
              }
              style={{ cursor: "default" }}
            >
              {mediaUrls[lightboxCreative.id] ? (
                <img src={mediaUrls[lightboxCreative.id]} alt={lightboxCreative.title} />
              ) : (
                <>
                  <div className="stage-meta">
                    <span>{lightboxCreative.treatment}</span>
                    <span>
                      {lightboxCreative.width}×{lightboxCreative.height}
                    </span>
                  </div>
                  <div className="stage-title">{lightboxCreative.title}</div>
                  <div className="stage-meta">
                    <span>{lightboxCreative.stage}</span>
                    <span>
                      {liveConfig && accessToken ? "Waiting for S3 render" : "Preview frame"}
                    </span>
                  </div>
                </>
              )}
            </div>

            <div style={{ display: "grid", gap: "18px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "start", gap: "12px" }}>
                <h2 style={{ fontSize: "1.25rem", fontWeight: 600, letterSpacing: "-0.025em" }}>
                  {lightboxCreative.title}
                </h2>
                <button
                  ref={lightboxCloseRef}
                  type="button"
                  className="btn-ghost"
                  onClick={() => setLightboxCreativeId(null)}
                >
                  Close
                </button>
              </div>

              <div className="mono muted" style={{ display: "grid", gap: "6px" }}>
                <div>
                  Stage: {lightboxCreative.stage} · {lightboxCreative.width} × {lightboxCreative.height}
                </div>
                <div>
                  Status: {lightboxCreative.productionState} · QA {lightboxCreative.qaStatus}
                  {typeof lightboxCreative.apcaLc === "number"
                    ? ` (Lc ${lightboxCreative.apcaLc})`
                    : ""}
                </div>
                <div>Approval: {lightboxCreative.approvalState}</div>
              </div>

              {authStatusNote && (
                <div role="status" className="studio-banner">
                  {authStatusNote}
                </div>
              )}

              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                {liveConfig && accessToken && activeOrgId ? (
                  (() => {
                    const renderInFlight =
                      lightboxCreative.productionState === "queued" ||
                      lightboxCreative.productionState === "generating" ||
                      lightboxCreative.productionState === "pixel_processing" ||
                      lightboxCreative.productionState === "qa";
                    return (
                      <button
                        type="button"
                        disabled={renderInFlight}
                        onClick={() => void handleQueueLiveRender(lightboxCreative.id)}
                        className="btn-ghost"
                      >
                        {renderInFlight
                          ? "Render queued"
                          : lightboxCreative.productionState === "failed"
                            ? "Retry render"
                            : "Queue render"}
                      </button>
                    );
                  })()
                ) : lightboxCreative.stage === "draft" ? (
                  <>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => handleRunQa(lightboxCreative.id, true)}
                    >
                      Pass QA
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => handleRunQa(lightboxCreative.id, false)}
                    >
                      Flag defect
                    </button>
                  </>
                ) : null}
                <button
                  type="button"
                  className="btn-ink"
                  onClick={() => handleSetApproval(lightboxCreative.id, "approved")}
                >
                  Approve
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => handleSetApproval(lightboxCreative.id, "changes_requested")}
                >
                  Request changes
                </button>
                {lightboxCreative.stage === "draft" && (
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={
                      lightboxCreative.promoted || !canPromoteToFinal(lightboxCreative)
                    }
                    onClick={() => handlePromoteFinal(lightboxCreative)}
                  >
                    Promote to 1536 × 1920 final
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
