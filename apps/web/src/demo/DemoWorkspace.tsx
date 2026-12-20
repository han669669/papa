import { useEffect, useReducer, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  KeyRound,
  Link2,
  Play,
  Plus,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import { Logo } from "@/components/Logo";
import { ClientPreviewModal } from "./ClientPreviewModal.js";
import { DemoArtwork } from "./DemoArtwork.js";
import { NewBriefModal } from "./NewBriefModal.js";
import { ReviewLoupeModal } from "./ReviewLoupeModal.js";
import { createInitialDemoState } from "./seed.js";
import {
  countAdsByFilter,
  demoReducer,
  filterAds,
  getBrandAds,
  isQaPassed,
  isValidHttpsUrl,
  statusLabel,
  treatmentLabel,
} from "./state.js";
import type { DemoAdStatus, DemoShareLink, DemoStudioFilter, DemoTab } from "./types.js";

const TABS: ReadonlyArray<readonly [DemoTab, string]> = [
  ["studio", "Studio"],
  ["brands", "Brands"],
  ["shares", "Share"],
  ["settings", "Settings"],
];

const FILTERS: ReadonlyArray<readonly [DemoStudioFilter, string]> = [
  ["all", "All"],
  ["to_review", "To review"],
  ["approved", "Approved"],
  ["final", "Finals"],
  ["needs_changes", "Changes"],
  ["rejected", "Rejected"],
];

const MCP_ENDPOINT = "https://api.heypapa.pro/mcp";

function statusPillClasses(status: DemoAdStatus): string {
  switch (status) {
    case "final":
      return "bg-[#1F7A7E]/12 text-[#1F7A7E] border-[#1F7A7E]/25";
    case "approved":
      return "bg-[#16794B]/10 text-[#16794B] border-[#16794B]/20";
    case "needs_changes":
      return "bg-[#FEF8EC] text-[#92400E] border-[#B45309]/25";
    case "rejected":
      return "bg-[#FCECEB] text-[#B83227] border-[#B83227]/20";
    case "to_review":
      return "bg-[#F1EFEA] text-[#191B19] border-[rgba(25,27,25,0.1)]";
  }
}

export function DemoWorkspace({
  marketingSiteUrl,
  authStatusNote,
  onDismissAuthStatusNote,
  onSignIn,
}: {
  marketingSiteUrl: string;
  authStatusNote: string | null;
  onDismissAuthStatusNote?: () => void;
  onSignIn?: () => void;
}) {
  const [state, dispatch] = useReducer(demoReducer, undefined, createInitialDemoState);
  const [reviewAdId, setReviewAdId] = useState<string | null>(null);
  const [briefModalOpen, setBriefModalOpen] = useState(false);
  const [previewShare, setPreviewShare] = useState<DemoShareLink | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  // Brands tab forms
  const [prodName, setProdName] = useState("");
  const [prodCategory, setProdCategory] = useState("");
  const [prodPack, setProdPack] = useState("");
  const [factClaim, setFactClaim] = useState("");
  const [factUrl, setFactUrl] = useState("");
  const [factError, setFactError] = useState<string | null>(null);

  // Share tab form
  const [shareTitle, setShareTitle] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  function notify(message: string) {
    setToast(message);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  }

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  function handleSignInClick() {
    if (onSignIn) {
      onSignIn();
    } else {
      notify("Sign-in is available on app.heypapa.pro.");
    }
  }

  async function copyText(text: string, id: string, label: string) {
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand("copy");
        document.body.removeChild(ta);
      } catch {
        copied = false;
      }
    }
    if (copied) {
      setCopiedId(id);
      notify(`Copied ${label}.`);
      window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800);
    } else {
      notify(`Could not copy ${label} automatically — select and copy it manually.`);
    }
  }

  const activeBrand = state.brands.find((b) => b.id === state.activeBrandId) ?? state.brands[0]!;
  const brandAds = getBrandAds(state);
  const filteredAds = filterAds(brandAds, state.studioFilter);
  const counts = countAdsByFilter(brandAds);
  const brandProducts = state.products.filter((p) => p.brandId === activeBrand.id);
  const brandFacts = state.facts.filter((f) => f.brandId === activeBrand.id);
  const brandPhotos = state.photos.filter((p) => p.brandId === activeBrand.id);
  const brandShares = state.shares.filter((s) => s.brandId === activeBrand.id);
  const brandExports = state.exports.filter((e) => e.brandId === activeBrand.id);
  const brandActivities = state.activities.filter((a) => a.brandId === activeBrand.id);

  const reviewQueue = filteredAds;
  const toReviewCount = counts.to_review;

  useEffect(() => {
    if (reviewAdId && !reviewQueue.some((a) => a.id === reviewAdId)) {
      setReviewAdId(null);
    }
  }, [reviewAdId, reviewQueue]);

  function startReview() {
    const inQueue = reviewQueue.find((a) => a.status === "to_review" && isQaPassed(a));
    if (inQueue) {
      setReviewAdId(inQueue.id);
      return;
    }
    const brandPending = brandAds.find((a) => a.status === "to_review" && isQaPassed(a));
    if (brandPending) {
      dispatch({ type: "SELECT_FILTER", filter: "all" });
      setReviewAdId(brandPending.id);
      return;
    }
    if (reviewQueue[0]) {
      setReviewAdId(reviewQueue[0].id);
    }
  }

  function handleAddProduct(e: FormEvent) {
    e.preventDefault();
    if (!prodName.trim()) return;
    dispatch({
      type: "ADD_PRODUCT",
      name: prodName,
      category: prodCategory,
      packSize: prodPack,
    });
    notify(`Added ${prodName.trim()} to ${activeBrand.name}.`);
    setProdName("");
    setProdCategory("");
    setProdPack("");
  }

  function handleAddFact(e: FormEvent) {
    e.preventDefault();
    if (!factClaim.trim()) {
      setFactError("Enter the claim you want Papa. to cite.");
      return;
    }
    if (!isValidHttpsUrl(factUrl)) {
      setFactError("Source link must start with https://");
      return;
    }
    dispatch({ type: "ADD_FACT", claim: factClaim, sourceUrl: factUrl });
    setFactClaim("");
    setFactUrl("");
    setFactError(null);
    notify("Sourced fact saved to this demo brand.");
  }

  function handleCreateShare(e: FormEvent) {
    e.preventDefault();
    const title = shareTitle.trim();
    if (!title) return;
    dispatch({ type: "CREATE_SHARE_LINK", title });
    setShareTitle("");
    notify(`Created review link "${title}".`);
  }

  return (
    <div className="flex min-h-screen flex-col bg-[#FBFAF7] text-[#191B19]">
      <a
        href="#demo-workspace-main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-[#1F7A7E] focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white"
      >
        Skip to workspace
      </a>

      {/* Editorial light workspace bar */}
      <header className="sticky top-0 z-30 border-b border-[rgba(25,27,25,0.08)] bg-[#FBFAF7]/95 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1320px] flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2.5 sm:px-6 lg:px-8">
          {/* Left: Logo + Brand Switcher */}
          <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
            <a
              href={marketingSiteUrl}
              aria-label="Papa. home"
              className="inline-flex min-h-11 shrink-0 items-center rounded-lg px-1 text-[#0B0C0B] transition-opacity motion-reduce:transition-none hover:opacity-80"
            >
              <Logo className="h-[19px] w-auto" dot="#1F7A7E" />
            </a>

            <span aria-hidden="true" className="h-4 w-px bg-[rgba(25,27,25,0.12)]" />

            <label className="relative flex min-w-0 items-center">
              <span className="sr-only">Active brand</span>
              <select
                aria-label="Active brand"
                value={activeBrand.id}
                onChange={(e) => {
                  dispatch({ type: "SELECT_BRAND", brandId: e.target.value });
                  setReviewAdId(null);
                  setPreviewShare(null);
                }}
                className="min-h-11 sm:min-h-9 max-w-[136px] sm:max-w-[172px] truncate rounded-full border border-[rgba(25,27,25,0.1)] bg-[#FFFFFF] pl-3 pr-7 text-[13px] font-medium text-[#191B19] transition-colors motion-reduce:transition-none hover:border-[rgba(25,27,25,0.22)]"
              >
                {state.brands.map((brand) => (
                  <option key={brand.id} value={brand.id}>
                    {brand.name}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {/* Center: 4-tab pill nav */}
          <nav
            aria-label="Workspace sections"
            className="order-3 flex w-full items-center rounded-full border border-[rgba(25,27,25,0.08)] bg-[#F1EFEA]/80 p-1 md:order-none md:w-auto"
          >
            {TABS.map(([id, label]) => {
              const active = state.activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => dispatch({ type: "SELECT_TAB", tab: id })}
                  className={`inline-flex min-h-11 md:min-h-8 flex-1 items-center justify-center rounded-full px-2.5 text-[13px] font-medium transition-colors duration-100 motion-reduce:transition-none md:flex-none md:px-4 ${
                    active
                      ? "bg-[#FFFFFF] text-[#0B0C0B] shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                      : "text-[#5E625E] hover:text-[#191B19]"
                  }`}
                >
                  <span className="centred-label">{label}</span>
                </button>
              );
            })}
          </nav>

          {/* Right: Demo badge, Reset when edited, Sign in */}
          <div className="flex shrink-0 items-center gap-2">
            <span className="inline-flex h-7 items-center gap-1.5 rounded-full border border-[#1F7A7E]/25 bg-[#1F7A7E]/8 px-2.5 text-[12px] font-medium text-[#1F7A7E]">
              <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#1F7A7E]" />
              <span className="centred-label">Demo</span>
            </span>

            {state.edited && (
              <button
                type="button"
                onClick={() => {
                  dispatch({ type: "RESET_DEMO" });
                  setReviewAdId(null);
                  setPreviewShare(null);
                  notify("Demo workspace reset.");
                }}
                className="inline-flex min-h-11 sm:min-h-9 items-center gap-1 rounded-full border border-[rgba(25,27,25,0.1)] bg-[#FFFFFF] px-2.5 text-[12px] font-medium text-[#5E625E] transition-colors motion-reduce:transition-none hover:text-[#191B19]"
                title="Reset demo edits"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span className="centred-label hidden sm:inline">Reset</span>
              </button>
            )}

            <button
              type="button"
              onClick={handleSignInClick}
              className="inline-flex min-h-11 sm:min-h-9 items-center justify-center rounded-full bg-[#0B0C0B] px-3.5 sm:px-4 text-[13px] font-medium text-[#FBFAF7] transition-colors motion-reduce:transition-none hover:bg-[#191B19]"
            >
              <span className="centred-label">Sign in</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main content */}
      <main
        id="demo-workspace-main"
        className="mx-auto w-full max-w-[1320px] flex-1 px-3 py-6 sm:px-6 sm:py-8 lg:px-8"
      >
        {/* Optional authStatusNote banner (invite / key-setup links) */}
        {authStatusNote && (
          <div
            role="status"
            className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#1F7A7E]/25 bg-[#FFFFFF] px-4 py-3 shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
          >
            <p className="min-w-0 flex-1 text-[13px] text-[#191B19]">{authStatusNote}</p>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={handleSignInClick}
                className="inline-flex min-h-11 sm:min-h-9 items-center rounded-xl bg-[#1F7A7E] px-3.5 text-[13px] font-medium text-white hover:bg-[#186366]"
              >
                <span className="centred-label">Sign in to continue</span>
              </button>
              {onDismissAuthStatusNote && (
                <button
                  type="button"
                  aria-label="Dismiss notice"
                  onClick={onDismissAuthStatusNote}
                  className="inline-flex min-h-11 min-w-11 sm:min-h-9 sm:min-w-9 items-center justify-center rounded-lg text-[#5E625E] hover:bg-[#FBFAF7] hover:text-[#191B19]"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>
        )}

        {/* ==================== STUDIO TAB ==================== */}
        {state.activeTab === "studio" && (
          <div className="space-y-6">
            {/* Compact studio header */}
            <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
              <div className="min-w-0">
                <p className="text-[12px] font-medium text-[#1F7A7E]">{activeBrand.niche}</p>
                <h1 className="mt-0.5 text-[24px] font-semibold tracking-[-0.02em] text-[#0B0C0B] sm:text-[28px]">
                  {activeBrand.name}
                </h1>
                <p className="mt-1 text-[13px] text-[#5E625E]">
                  {counts.all} ads in studio · {toReviewCount} waiting for review · {counts.final} final ready for export
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setBriefModalOpen(true)}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-xl bg-[#0B0C0B] px-4 text-[13px] font-medium text-[#FBFAF7] transition-colors motion-reduce:transition-none hover:bg-[#191B19]"
                >
                  <Plus className="h-4 w-4 text-[#85CED1]" />
                  <span className="centred-label">New brief</span>
                </button>
                <button
                  type="button"
                  onClick={startReview}
                  disabled={brandAds.length === 0}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-[rgba(25,27,25,0.12)] bg-[#FFFFFF] px-4 text-[13px] font-medium text-[#191B19] transition-colors motion-reduce:transition-none hover:bg-[#F1EFEA]/70 disabled:opacity-40"
                >
                  <Play className="h-3.5 w-3.5 text-[#1F7A7E]" />
                  <span className="centred-label">
                    Start review ({toReviewCount > 0 ? toReviewCount : counts.all})
                  </span>
                </button>
              </div>
            </div>

            {/* Compact horizontal segmented filter bar */}
            <div className="-mx-3 overflow-x-auto px-3 sm:mx-0 sm:px-0">
              <div
                role="group"
                aria-label="Filter studio ads"
                className="inline-flex min-w-max items-center gap-1 rounded-xl border border-[rgba(25,27,25,0.08)] bg-[#FFFFFF] p-1"
              >
                {FILTERS.map(([id, label]) => {
                  const active = state.studioFilter === id;
                  const count = counts[id];
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => dispatch({ type: "SELECT_FILTER", filter: id })}
                      className={`inline-flex min-h-11 sm:min-h-9 items-center gap-1.5 rounded-lg px-3 text-[13px] font-medium transition-colors duration-100 motion-reduce:transition-none ${
                        active
                          ? "bg-[#191B19] text-[#FBFAF7]"
                          : "text-[#5E625E] hover:bg-[#FBFAF7] hover:text-[#191B19]"
                      }`}
                    >
                      <span className="centred-label">{label}</span>
                      <span
                        className={`centred-label centred-figure rounded-md px-1.5 py-0.5 font-mono text-[11px] tabular-nums ${
                          active ? "bg-white/15 text-[#FBFAF7]" : "bg-[#F1EFEA] text-[#5E625E]"
                        }`}
                      >
                        {count}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Studio Grid + Recent Activity */}
            <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_300px] xl:items-start">
              {/* 4:5 Asset-first grid */}
              {filteredAds.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[rgba(25,27,25,0.16)] bg-[#FFFFFF] px-6 py-14 text-center">
                  <p className="text-[15px] font-medium text-[#191B19]">No ads in this filter.</p>
                  <p className="mt-1 text-[13px] text-[#5E625E]">
                    Switch back to All or start a new brief to create fresh 4:5 drafts.
                  </p>
                  <button
                    type="button"
                    onClick={() => dispatch({ type: "SELECT_FILTER", filter: "all" })}
                    className="mt-4 inline-flex min-h-11 items-center rounded-xl border border-[rgba(25,27,25,0.12)] bg-[#FBFAF7] px-4 text-[13px] font-medium text-[#191B19] hover:bg-[#F1EFEA]"
                  >
                    <span className="centred-label">Show all ads</span>
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {filteredAds.map((ad, idx) => (
                    <article
                      key={ad.id}
                      className="group flex flex-col overflow-hidden rounded-2xl border border-[rgba(25,27,25,0.08)] bg-[#FFFFFF] transition-shadow duration-150 motion-reduce:transition-none hover:shadow-[0_12px_28px_rgba(11,12,11,0.08)]"
                    >
                      <div className="relative">
                        <button
                          type="button"
                          onClick={() => setReviewAdId(ad.id)}
                          aria-label={`Review ${ad.title}`}
                          className="block w-full text-left focus-visible:outline-none"
                        >
                          <DemoArtwork
                            ad={ad}
                            priority={idx < 3}
                            sizes="(max-width: 640px) 96vw, (max-width: 1024px) 46vw, 310px"
                          />
                        </button>

                        {/* Top-left subtle status pill */}
                        <div className="pointer-events-none absolute left-2.5 top-2.5 flex items-center gap-1.5">
                          <span
                            className={`inline-flex h-6 items-center rounded-full border px-2.5 text-[11px] font-medium backdrop-blur-sm ${statusPillClasses(ad.status)} bg-[#FFFFFF]/92`}
                          >
                            <span className="centred-label">{statusLabel(ad.status)}</span>
                          </span>
                        </div>

                        {/* Top-right QA indicator */}
                        <div className="pointer-events-none absolute right-2.5 top-2.5">
                          <span
                            className={`inline-flex h-6 items-center gap-1 rounded-full px-2 text-[11px] font-medium backdrop-blur-sm ${
                              isQaPassed(ad)
                                ? "bg-[#0B0C0B]/75 text-[#85CED1]"
                                : "bg-[#B83227] text-white"
                            }`}
                          >
                            {isQaPassed(ad) ? (
                              <CheckCircle2 className="h-3 w-3" />
                            ) : (
                              <AlertTriangle className="h-3 w-3" />
                            )}
                            <span className="centred-label">{isQaPassed(ad) ? "QA pass" : "QA fail"}</span>
                          </span>
                        </div>

                        {/* Hover/focus quick actions on desktop */}
                        <div className="pointer-events-none absolute inset-x-2.5 bottom-2.5 hidden items-center justify-end gap-1.5 opacity-0 transition-opacity duration-100 motion-reduce:transition-none group-hover:opacity-100 group-focus-within:opacity-100 sm:flex">
                          <button
                            type="button"
                            onClick={() => setReviewAdId(ad.id)}
                            className="pointer-events-auto inline-flex h-8 items-center rounded-lg bg-[#FFFFFF]/95 px-2.5 text-[12px] font-medium text-[#0B0C0B] shadow-sm hover:bg-[#FFFFFF]"
                          >
                            <span className="centred-label">Review</span>
                          </button>
                          {ad.status !== "approved" && ad.status !== "final" && (
                            <button
                              type="button"
                              onClick={() => {
                                dispatch({ type: "APPROVE_AD", adId: ad.id });
                                notify(`Approved ${ad.title}.`);
                              }}
                              className="pointer-events-auto inline-flex h-8 items-center gap-1 rounded-lg bg-[#0B0C0B]/92 px-2.5 text-[12px] font-medium text-[#FBFAF7] shadow-sm hover:bg-[#0B0C0B]"
                            >
                              <Check className="h-3.5 w-3.5 text-[#85CED1]" />
                              <span className="centred-label">Approve</span>
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-1 flex-col justify-between gap-2.5 p-3.5">
                        <div className="min-w-0">
                          <button
                            type="button"
                            onClick={() => setReviewAdId(ad.id)}
                            className="block w-full truncate text-left text-[14px] font-semibold text-[#191B19] hover:text-[#1F7A7E]"
                          >
                            {ad.title}
                          </button>
                          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-[#5E625E]">
                            <span>{treatmentLabel(ad.treatment)}</span>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono text-[11px]">{ad.dimensions}</span>
                            {ad.version > 1 && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono text-[11px] text-[#1F7A7E]">v{ad.version}</span>
                              </>
                            )}
                          </div>
                        </div>

                        {/* Mobile-friendly action row */}
                        <div className="flex items-center gap-2 sm:hidden">
                          <button
                            type="button"
                            onClick={() => setReviewAdId(ad.id)}
                            className="inline-flex min-h-11 flex-1 items-center justify-center rounded-xl border border-[rgba(25,27,25,0.12)] bg-[#FBFAF7] px-3 text-[12px] font-medium text-[#191B19]"
                          >
                            <span className="centred-label">Review</span>
                          </button>
                          {ad.status !== "approved" && ad.status !== "final" && (
                            <button
                              type="button"
                              onClick={() => {
                                dispatch({ type: "APPROVE_AD", adId: ad.id });
                                notify(`Approved ${ad.title}.`);
                              }}
                              className="inline-flex min-h-11 flex-1 items-center justify-center gap-1 rounded-xl bg-[#0B0C0B] px-3 text-[12px] font-medium text-[#FBFAF7]"
                            >
                              <Check className="h-3.5 w-3.5 text-[#85CED1]" />
                              <span className="centred-label">Approve</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              )}

              {/* Compact Recent activity sidebar */}
              <aside className="rounded-2xl border border-[rgba(25,27,25,0.08)] bg-[#FFFFFF] p-4">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-[14px] font-semibold text-[#191B19]">Recent activity</h2>
                  <span className="font-mono text-[11px] text-[#5E625E] tabular-nums">
                    {brandActivities.length}
                  </span>
                </div>
                <ul className="mt-3 divide-y divide-[rgba(25,27,25,0.06)]">
                  {brandActivities.slice(0, 8).map((item) => (
                    <li key={item.id} className="py-2.5 first:pt-0 last:pb-0">
                      <p className="text-[13px] leading-[1.4] text-[#191B19]">
                        <span className="font-medium">{item.actor}</span> · {item.summary}
                      </p>
                      <p className="mt-0.5 text-[11px] text-[#5E625E]">{item.at}</p>
                    </li>
                  ))}
                </ul>
              </aside>
            </div>
          </div>
        )}

        {/* ==================== BRANDS TAB ==================== */}
        {state.activeTab === "brands" && (
          <div className="space-y-6">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <p className="text-[12px] font-medium text-[#1F7A7E]">Brand kit</p>
                <h1 className="mt-0.5 text-[24px] font-semibold tracking-[-0.02em] text-[#0B0C0B]">
                  {activeBrand.name}
                </h1>
                <p className="mt-1 text-[13px] text-[#5E625E]">{activeBrand.tagline}</p>
              </div>
              <button
                type="button"
                onClick={() => setBriefModalOpen(true)}
                className="inline-flex min-h-11 items-center gap-1.5 self-start rounded-xl bg-[#0B0C0B] px-4 text-[13px] font-medium text-[#FBFAF7] hover:bg-[#191B19] sm:self-auto"
              >
                <Sparkles className="h-4 w-4 text-[#85CED1]" />
                <span className="centred-label">Start a brief</span>
              </button>
            </div>

            {/* Readiness strip */}
            <div className="grid grid-cols-1 gap-3 rounded-2xl border border-[rgba(25,27,25,0.08)] bg-[#FFFFFF] p-4 sm:grid-cols-3">
              {(
                [
                  ["Product", `${brandProducts.length} ready`, brandProducts.length > 0],
                  ["Product photo", `${brandPhotos.length} locked`, brandPhotos.length > 0],
                  ["Sourced fact", `${brandFacts.length} verified`, brandFacts.length > 0],
                ] as const
              ).map(([label, meta, ok]) => (
                <div key={label} className="flex items-center gap-2.5">
                  <CheckCircle2 className={`h-4 w-4 shrink-0 ${ok ? "text-[#1F7A7E]" : "text-[#5E625E]"}`} />
                  <div>
                    <p className="text-[13px] font-medium text-[#191B19]">{label}</p>
                    <p className="text-[12px] text-[#5E625E]">{meta}</p>
                  </div>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              {/* Products */}
              <section className="space-y-4 rounded-2xl border border-[rgba(25,27,25,0.08)] bg-[#FFFFFF] p-5">
                <h2 className="text-[15px] font-semibold text-[#191B19]">Products</h2>
                <ul className="divide-y divide-[rgba(25,27,25,0.06)]">
                  {brandProducts.map((p) => (
                    <li key={p.id} className="flex items-center justify-between gap-3 py-2.5 first:pt-0">
                      <div className="min-w-0">
                        <p className="truncate text-[14px] font-medium text-[#191B19]">{p.name}</p>
                        <p className="text-[12px] text-[#5E625E]">{p.category}</p>
                      </div>
                      <span className="shrink-0 font-mono text-[11px] text-[#5E625E]">{p.packSize}</span>
                    </li>
                  ))}
                </ul>

                <form onSubmit={handleAddProduct} className="space-y-2.5 border-t border-[rgba(25,27,25,0.08)] pt-4">
                  <p className="text-[12px] font-medium text-[#191B19]">Add product</p>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <input
                      type="text"
                      aria-label="Product name"
                      value={prodName}
                      onChange={(e) => setProdName(e.target.value)}
                      placeholder="Product name"
                      className="min-h-11 rounded-xl border border-[rgba(25,27,25,0.14)] bg-[#FFFFFF] px-3 text-[13px]"
                    />
                    <input
                      type="text"
                      aria-label="Product category"
                      value={prodCategory}
                      onChange={(e) => setProdCategory(e.target.value)}
                      placeholder="Category"
                      className="min-h-11 rounded-xl border border-[rgba(25,27,25,0.14)] bg-[#FFFFFF] px-3 text-[13px]"
                    />
                    <input
                      type="text"
                      aria-label="Pack size"
                      value={prodPack}
                      onChange={(e) => setProdPack(e.target.value)}
                      placeholder="Pack size"
                      className="min-h-11 rounded-xl border border-[rgba(25,27,25,0.14)] bg-[#FFFFFF] px-3 text-[13px]"
                    />
                  </div>
                  <button
                    type="submit"
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-[rgba(25,27,25,0.12)] bg-[#FBFAF7] px-3.5 text-[13px] font-medium text-[#191B19] hover:bg-[#F1EFEA]"
                  >
                    <Plus className="h-3.5 w-3.5 text-[#1F7A7E]" />
                    <span className="centred-label">Add product</span>
                  </button>
                </form>
              </section>

              {/* Sourced facts */}
              <section className="space-y-4 rounded-2xl border border-[rgba(25,27,25,0.08)] bg-[#FFFFFF] p-5">
                <h2 className="text-[15px] font-semibold text-[#191B19]">Sourced facts</h2>
                <ul className="space-y-2.5">
                  {brandFacts.map((fact) => (
                    <li key={fact.id} className="rounded-xl border border-[rgba(25,27,25,0.06)] bg-[#FBFAF7] p-3">
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-[13px] leading-[1.45] text-[#191B19]">{fact.claim}</p>
                        <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-[#1F7A7E]/10 px-2 text-[11px] font-medium text-[#1F7A7E]">
                          <ShieldCheck className="h-3 w-3" />
                          <span className="centred-label">Verified</span>
                        </span>
                      </div>
                      <p className="mt-1 truncate font-mono text-[11px] text-[#5E625E]">{fact.sourceUrl}</p>
                    </li>
                  ))}
                </ul>

                <form onSubmit={handleAddFact} className="space-y-2.5 border-t border-[rgba(25,27,25,0.08)] pt-4">
                  <p className="text-[12px] font-medium text-[#191B19]">Add sourced fact</p>
                  <input
                    type="text"
                    aria-label="Fact claim"
                    value={factClaim}
                    onChange={(e) => {
                      setFactClaim(e.target.value);
                      if (factError) setFactError(null);
                    }}
                    placeholder="Checkable product claim..."
                    className="min-h-11 w-full rounded-xl border border-[rgba(25,27,25,0.14)] bg-[#FFFFFF] px-3 text-[13px]"
                  />
                  <input
                    type="url"
                    aria-label="Source URL"
                    value={factUrl}
                    onChange={(e) => {
                      setFactUrl(e.target.value);
                      if (factError) setFactError(null);
                    }}
                    placeholder="https://example.com/spec-sheet"
                    className="min-h-11 w-full rounded-xl border border-[rgba(25,27,25,0.14)] bg-[#FFFFFF] px-3 font-mono text-[13px]"
                  />
                  {factError && (
                    <p role="alert" className="text-[12px] text-[#B83227]">
                      {factError}
                    </p>
                  )}
                  <button
                    type="submit"
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-[rgba(25,27,25,0.12)] bg-[#FBFAF7] px-3.5 text-[13px] font-medium text-[#191B19] hover:bg-[#F1EFEA]"
                  >
                    <Plus className="h-3.5 w-3.5 text-[#1F7A7E]" />
                    <span className="centred-label">Add sourced fact</span>
                  </button>
                </form>
              </section>
            </div>

            {/* Photos + Ad Rules */}
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
              <section className="space-y-4 rounded-2xl border border-[rgba(25,27,25,0.08)] bg-[#FFFFFF] p-5">
                <h2 className="text-[15px] font-semibold text-[#191B19]">Product photos</h2>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                  {brandPhotos.map((photo) => (
                    <figure key={photo.id} className="overflow-hidden rounded-xl border border-[rgba(25,27,25,0.08)] bg-[#FBFAF7]">
                      <div className="aspect-[4/5] w-full overflow-hidden bg-[#191B19]">
                        <img
                          src={photo.image800}
                          srcSet={`${photo.image480} 480w, ${photo.image800} 800w`}
                          sizes="(max-width: 640px) 44vw, 220px"
                          alt={photo.label}
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <figcaption className="p-2.5">
                        <p className="truncate text-[12px] font-medium text-[#191B19]">{photo.label}</p>
                        <p className="font-mono text-[11px] text-[#5E625E]">{photo.dimensions}</p>
                      </figcaption>
                    </figure>
                  ))}
                </div>
              </section>

              <section className="space-y-4 rounded-2xl border border-[rgba(25,27,25,0.08)] bg-[#FFFFFF] p-5">
                <h2 className="text-[15px] font-semibold text-[#191B19]">Ad rules</h2>
                <div>
                  <p className="text-[12px] font-medium text-[#5E625E]">Brand voice</p>
                  <p className="mt-1 text-[13px] leading-[1.5] text-[#191B19]">{activeBrand.rules.voice}</p>
                </div>
                <div>
                  <p className="text-[12px] font-medium text-[#5E625E]">Do not claim</p>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {activeBrand.rules.doNotClaim.map((phrase) => (
                      <span
                        key={phrase}
                        className="inline-flex h-7 items-center rounded-full border border-[#B83227]/20 bg-[#FCECEB] px-2.5 text-[12px] text-[#B83227]"
                      >
                        <span className="centred-label">{phrase}</span>
                      </span>
                    ))}
                  </div>
                </div>
                <p className="text-[12px] text-[#5E625E]">
                  {activeBrand.rules.skipLogoOverlay
                    ? "Logo overlay is turned off for new drafts."
                    : "Packaging label lock is enforced on every draft."}
                </p>
              </section>
            </div>
          </div>
        )}

        {/* ==================== SHARE TAB ==================== */}
        {state.activeTab === "shares" && (
          <div className="space-y-6">
            <div>
              <p className="text-[12px] font-medium text-[#1F7A7E]">Client review & delivery</p>
              <h1 className="mt-0.5 text-[24px] font-semibold tracking-[-0.02em] text-[#0B0C0B]">
                Share · {activeBrand.name}
              </h1>
              <p className="mt-1 text-[13px] text-[#5E625E]">
                Send a read-and-approve link without requiring client sign-in, or bundle approved finals into a ZIP.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              {/* Client review links */}
              <section className="space-y-4 rounded-2xl border border-[rgba(25,27,25,0.08)] bg-[#FFFFFF] p-5">
                <h2 className="text-[15px] font-semibold text-[#191B19]">Client review links</h2>
                <ul className="space-y-3">
                  {brandShares.map((share) => {
                    const demoUrl = `https://app.heypapa.pro/r/${share.slug}`;
                    return (
                      <li
                        key={share.id}
                        className="space-y-3 rounded-xl border border-[rgba(25,27,25,0.08)] bg-[#FBFAF7] p-3.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate text-[14px] font-medium text-[#191B19]">{share.title}</p>
                            <p className="mt-0.5 truncate font-mono text-[11px] text-[#5E625E]">{demoUrl}</p>
                          </div>
                          <span
                            className={`inline-flex h-6 shrink-0 items-center rounded-full px-2.5 text-[11px] font-medium ${
                              share.active
                                ? "bg-[#1F7A7E]/12 text-[#1F7A7E]"
                                : "bg-[#E6E3DB] text-[#5E625E]"
                            }`}
                          >
                            <span className="centred-label">{share.active ? "Active" : "Off"}</span>
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={!share.active}
                            onClick={() => setPreviewShare(share)}
                            className="inline-flex min-h-11 sm:min-h-9 items-center gap-1.5 rounded-lg bg-[#0B0C0B] px-3 text-[12px] font-medium text-[#FBFAF7] hover:bg-[#191B19] disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            <Eye className="h-3.5 w-3.5 text-[#85CED1]" />
                            <span className="centred-label">Preview client view</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void copyText(demoUrl, share.id, "demo review link")}
                            className="inline-flex min-h-11 sm:min-h-9 items-center gap-1.5 rounded-lg border border-[rgba(25,27,25,0.12)] bg-[#FFFFFF] px-3 text-[12px] font-medium text-[#191B19] hover:bg-[#F1EFEA]"
                          >
                            {copiedId === share.id ? <Check className="h-3.5 w-3.5 text-[#1F7A7E]" /> : <Copy className="h-3.5 w-3.5 text-[#5E625E]" />}
                            <span className="centred-label">{copiedId === share.id ? "Copied" : "Copy link"}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              dispatch({ type: "TOGGLE_SHARE_LINK", shareId: share.id });
                              notify(share.active ? "Review link turned off." : "Review link turned on.");
                            }}
                            className="inline-flex min-h-11 sm:min-h-9 items-center rounded-lg border border-[rgba(25,27,25,0.1)] bg-[#FFFFFF] px-3 text-[12px] font-medium text-[#5E625E] hover:text-[#191B19]"
                          >
                            <span className="centred-label">{share.active ? "Turn off" : "Turn on"}</span>
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>

                <form onSubmit={handleCreateShare} className="space-y-2.5 border-t border-[rgba(25,27,25,0.08)] pt-4">
                  <label className="block space-y-1.5">
                    <span className="text-[12px] font-medium text-[#191B19]">Create new review link</span>
                    <input
                      type="text"
                      value={shareTitle}
                      onChange={(e) => setShareTitle(e.target.value)}
                      placeholder={`e.g. ${activeBrand.name} · Week 13 review`}
                      className="min-h-11 w-full rounded-xl border border-[rgba(25,27,25,0.14)] bg-[#FFFFFF] px-3 text-[13px]"
                    />
                  </label>
                  <button
                    type="submit"
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-[rgba(25,27,25,0.12)] bg-[#FBFAF7] px-3.5 text-[13px] font-medium text-[#191B19] hover:bg-[#F1EFEA]"
                  >
                    <Link2 className="h-3.5 w-3.5 text-[#1F7A7E]" />
                    <span className="centred-label">Create link</span>
                  </button>
                </form>
              </section>

              {/* ZIP Exports */}
              <section className="space-y-4 rounded-2xl border border-[rgba(25,27,25,0.08)] bg-[#FFFFFF] p-5">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-[15px] font-semibold text-[#191B19]">ZIP exports</h2>
                  <button
                    type="button"
                    disabled={counts.final === 0}
                    onClick={() => {
                      if (counts.final === 0) return;
                      dispatch({ type: "CREATE_EXPORT" });
                      notify(`Prepared demo ZIP export (${counts.final} ${counts.final === 1 ? "final" : "finals"}).`);
                    }}
                    className="inline-flex min-h-11 sm:min-h-9 items-center gap-1.5 rounded-xl bg-[#0B0C0B] px-3.5 text-[12px] font-medium text-[#FBFAF7] hover:bg-[#191B19] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Download className="h-3.5 w-3.5 text-[#85CED1]" />
                    <span className="centred-label">Create export</span>
                  </button>
                </div>
                <ul className="space-y-2.5">
                  {brandExports.map((exp) => (
                    <li
                      key={exp.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[rgba(25,27,25,0.08)] bg-[#FBFAF7] px-3.5 py-3"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-[14px] font-medium text-[#191B19]">{exp.title}</p>
                        <p className="text-[12px] text-[#5E625E]">
                          {exp.fileCount} {exp.fileCount === 1 ? "file" : "files"} · <span className="font-mono text-[11px]">{exp.sizeLabel}</span> · {exp.createdAtLabel}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => notify("Demo export preview ready. Sign in to download real ZIP files.")}
                        className="inline-flex min-h-11 sm:min-h-9 items-center gap-1.5 rounded-lg border border-[rgba(25,27,25,0.12)] bg-[#FFFFFF] px-3 text-[12px] font-medium text-[#191B19] hover:bg-[#F1EFEA]"
                      >
                        <Download className="h-3.5 w-3.5 text-[#1F7A7E]" />
                        <span className="centred-label">Ready</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            </div>
          </div>
        )}

        {/* ==================== SETTINGS TAB ==================== */}
        {state.activeTab === "settings" && (
          <div className="space-y-6">
            {/* Demo sign-in banner */}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#1F7A7E]/25 bg-[#FFFFFF] px-5 py-4">
              <div>
                <p className="text-[14px] font-semibold text-[#0B0C0B]">
                  Interactive demo · Sign in to connect your own keys, AI apps, and team
                </p>
                <p className="mt-0.5 text-[13px] text-[#5E625E]">
                  Nothing in this demo is sent to a server or stored on your account.
                </p>
              </div>
              <button
                type="button"
                onClick={handleSignInClick}
                className="inline-flex min-h-11 items-center rounded-xl bg-[#1F7A7E] px-4 text-[13px] font-medium text-white hover:bg-[#186366]"
              >
                <span className="centred-label">Sign in to workspace</span>
              </button>
            </div>

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              {/* Connected AI (MCP) */}
              <section className="space-y-4 rounded-2xl border border-[rgba(25,27,25,0.08)] bg-[#FFFFFF] p-5">
                <h2 className="text-[15px] font-semibold text-[#191B19]">Connected AI (MCP)</h2>
                <p className="text-[13px] text-[#5E625E]">
                  Run briefs, review drafts, and fetch sourced facts from your AI app.
                </p>
                <div className="flex items-center justify-between gap-2 rounded-xl border border-[rgba(25,27,25,0.1)] bg-[#FBFAF7] px-3 py-2">
                  <code className="truncate font-mono text-[12px] text-[#191B19]">{MCP_ENDPOINT}</code>
                  <button
                    type="button"
                    onClick={() => void copyText(MCP_ENDPOINT, "mcp-url", "MCP endpoint")}
                    className="inline-flex min-h-11 sm:min-h-8 shrink-0 items-center gap-1 rounded-lg border border-[rgba(25,27,25,0.12)] bg-[#FFFFFF] px-2.5 text-[12px] font-medium text-[#191B19] hover:bg-[#F1EFEA]"
                  >
                    {copiedId === "mcp-url" ? <Check className="h-3.5 w-3.5 text-[#1F7A7E]" /> : <Copy className="h-3.5 w-3.5 text-[#5E625E]" />}
                    <span className="centred-label">{copiedId === "mcp-url" ? "Copied" : "Copy"}</span>
                  </button>
                </div>
                <ul className="divide-y divide-[rgba(25,27,25,0.06)]">
                  {(
                    [
                      ["Claude", "Connected in demo"],
                      ["ChatGPT", "Supported via OAuth"],
                      ["Cursor", "Supported via OAuth"],
                    ] as const
                  ).map(([appName, status]) => (
                    <li key={appName} className="flex items-center justify-between py-2.5 text-[13px]">
                      <span className="font-medium text-[#191B19]">{appName}</span>
                      <span className="text-[12px] text-[#1F7A7E]">{status}</span>
                    </li>
                  ))}
                </ul>
              </section>

              {/* BYOK keys preview */}
              <section className="space-y-4 rounded-2xl border border-[rgba(25,27,25,0.08)] bg-[#FFFFFF] p-5">
                <div className="flex items-center gap-2">
                  <KeyRound className="h-4 w-4 text-[#1F7A7E]" />
                  <h2 className="text-[15px] font-semibold text-[#191B19]">Provider keys (BYOK preview)</h2>
                </div>
                <p className="text-[13px] text-[#5E625E]">
                  In a live workspace, keys are KMS envelope-encrypted per workspace and never leave your server.
                </p>
                <ul className="space-y-2.5">
                  {(
                    [
                      ["fal.ai", "Image rendering", "Demo preview"],
                      ["Parallel", "Product research & sourced facts", "Demo preview"],
                    ] as const
                  ).map(([provider, role, status]) => (
                    <li
                      key={provider}
                      className="flex items-center justify-between gap-3 rounded-xl border border-[rgba(25,27,25,0.08)] bg-[#FBFAF7] px-3.5 py-3"
                    >
                      <div>
                        <p className="text-[13px] font-medium text-[#191B19]">{provider}</p>
                        <p className="text-[12px] text-[#5E625E]">{role}</p>
                      </div>
                      <span className="inline-flex h-6 items-center rounded-full bg-[#FFFFFF] px-2.5 text-[11px] font-medium text-[#5E625E] border border-[rgba(25,27,25,0.08)]">
                        <span className="centred-label">{status}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </section>

              {/* Team */}
              <section className="space-y-4 rounded-2xl border border-[rgba(25,27,25,0.08)] bg-[#FFFFFF] p-5">
                <div className="flex items-center gap-2">
                  <Users className="h-4 w-4 text-[#1F7A7E]" />
                  <h2 className="text-[15px] font-semibold text-[#191B19]">Team</h2>
                </div>
                <ul className="divide-y divide-[rgba(25,27,25,0.06)]">
                  {state.members.map((member) => (
                    <li key={member.id} className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                      <div className="min-w-0">
                        <p className="truncate text-[13px] font-medium text-[#191B19]">{member.name}</p>
                        <p className="truncate font-mono text-[11px] text-[#5E625E]">{member.email}</p>
                      </div>
                      <span className="inline-flex h-6 shrink-0 items-center rounded-full bg-[#F1EFEA] px-2.5 text-[11px] font-medium text-[#191B19]">
                        <span className="centred-label">{member.role}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </section>

              {/* Activity */}
              <section className="space-y-4 rounded-2xl border border-[rgba(25,27,25,0.08)] bg-[#FFFFFF] p-5">
                <h2 className="text-[15px] font-semibold text-[#191B19]">Activity</h2>
                <ul className="divide-y divide-[rgba(25,27,25,0.06)]">
                  {brandActivities.slice(0, 6).map((item) => (
                    <li key={item.id} className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0 text-[13px]">
                      <p className="min-w-0 text-[#191B19]">
                        <span className="font-medium">{item.actor}</span> · {item.summary}
                      </p>
                      <span className="shrink-0 text-[11px] text-[#5E625E]">{item.at}</span>
                    </li>
                  ))}
                </ul>
              </section>
            </div>
          </div>
        )}
      </main>

      {/* Calm editorial footer (no 2FA Reset link in Demo mode) */}
      <footer className="border-t border-[rgba(25,27,25,0.08)] bg-[#FBFAF7] py-4">
        <div className="mx-auto flex max-w-[1320px] flex-wrap items-center justify-between gap-2 px-3 text-[12px] text-[#5E625E] sm:px-6 lg:px-8">
          <p>Interactive sample workspace · Sample ads only · Nothing is saved to a server.</p>
          <a
            href={marketingSiteUrl}
            className="font-medium text-[#1F7A7E] hover:underline"
          >
            Back to heypapa.pro
          </a>
        </div>
      </footer>

      {/* Modals */}
      <ReviewLoupeModal
        ads={reviewQueue}
        activeId={reviewAdId}
        products={brandProducts}
        facts={brandFacts}
        onSelectId={setReviewAdId}
        onClose={() => setReviewAdId(null)}
        onApprove={(id) => {
          dispatch({ type: "APPROVE_AD", adId: id });
          notify("Draft approved.");
        }}
        onRequestChanges={(id, tags, note) => {
          dispatch({ type: "REQUEST_CHANGES", adId: id, tags, note });
          notify("Change request recorded.");
        }}
        onReject={(id) => {
          dispatch({ type: "REJECT_AD", adId: id });
          notify("Draft rejected.");
        }}
        onPromoteToFinal={(id) => {
          dispatch({ type: "PROMOTE_TO_FINAL", adId: id });
          notify("Promoted to final.");
        }}
        onRefine={(id) => {
          dispatch({ type: "REFINE_AD", adId: id });
          notify("Refined draft ready for review.");
        }}
        onToggleQaFailure={(id) => {
          dispatch({ type: "TOGGLE_QA_FAILURE", adId: id });
        }}
      />

      <NewBriefModal
        open={briefModalOpen}
        brandName={activeBrand.name}
        products={brandProducts}
        photos={brandPhotos}
        facts={brandFacts}
        onClose={() => setBriefModalOpen(false)}
        onSubmit={(input) => {
          dispatch({ type: "CREATE_BRIEF", ...input });
          notify(`Created ${input.count} drafts for "${input.briefName}".`);
        }}
      />

      <ClientPreviewModal
        share={previewShare}
        brandName={activeBrand.name}
        ads={brandAds}
        onClose={() => setPreviewShare(null)}
        onClientApprove={(adId) => {
          dispatch({ type: "APPROVE_AD", adId, actor: "Client" });
          notify("Client approval recorded in Studio.");
        }}
        onClientRequestChanges={(adId) => {
          dispatch({
            type: "REQUEST_CHANGES",
            adId,
            tags: ["Client feedback"],
            note: "Please adjust copy from client preview.",
            actor: "Client",
          });
          notify("Client change request recorded in Studio.");
        }}
      />

      {/* Calm toast */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-xl bg-[#0B0C0B] px-4 py-2.5 text-[13px] font-medium text-[#FBFAF7] shadow-lg"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0 text-[#85CED1]" />
          <span>{toast}</span>
        </div>
      )}
    </div>
  );
}
