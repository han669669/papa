import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  MessageSquare,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
  XCircle,
} from "lucide-react";
import { DemoArtwork } from "./DemoArtwork.js";
import { isQaPassed, statusLabel, treatmentLabel } from "./state.js";
import type { DemoAd, DemoFact, DemoProduct } from "./types.js";
import { useDialogA11y } from "./useDialogA11y.js";

const QUICK_CHANGE_TAGS = [
  "Tighten copy",
  "Stronger contrast",
  "Adjust crop",
  "Check product label",
];

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export function ReviewLoupeModal({
  ads,
  activeId,
  products,
  facts,
  onSelectId,
  onClose,
  onApprove,
  onRequestChanges,
  onReject,
  onPromoteToFinal,
  onRefine,
  onToggleQaFailure,
}: {
  ads: DemoAd[];
  activeId: string | null;
  products: DemoProduct[];
  facts: DemoFact[];
  onSelectId: (id: string) => void;
  onClose: () => void;
  onApprove: (id: string) => void;
  onRequestChanges: (id: string, tags: string[], note: string) => void;
  onReject: (id: string) => void;
  onPromoteToFinal: (id: string) => void;
  onRefine: (id: string) => void;
  onToggleQaFailure: (id: string) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [changeFormOpen, setChangeFormOpen] = useState(false);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [changeNote, setChangeNote] = useState("");

  const index = activeId ? ads.findIndex((a) => a.id === activeId) : -1;
  const ad = index >= 0 ? ads[index]! : null;
  const open = Boolean(ad);

  useDialogA11y(open, dialogRef, onClose);

  useEffect(() => {
    setChangeFormOpen(false);
    setSelectedTags(ad?.changeTags ?? []);
    setChangeNote(ad?.changeNote ?? "");
  }, [ad?.id, ad?.changeNote, ad?.changeTags]);

  useEffect(() => {
    if (!ad) return;
    function onKey(e: KeyboardEvent) {
      if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowLeft" && index > 0) {
        e.preventDefault();
        onSelectId(ads[index - 1]!.id);
      } else if (e.key === "ArrowRight" && index < ads.length - 1) {
        e.preventDefault();
        onSelectId(ads[index + 1]!.id);
      } else if (e.key.toLowerCase() === "a") {
        e.preventDefault();
        onApprove(ad!.id);
      } else if (e.key.toLowerCase() === "c") {
        e.preventDefault();
        setChangeFormOpen(true);
      } else if (e.key.toLowerCase() === "r") {
        e.preventDefault();
        onReject(ad!.id);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ad, ads, index, onApprove, onReject, onSelectId]);

  if (!ad) return null;

  const product = products.find((p) => p.id === ad.productId);
  const linkedFacts = facts.filter((f) => ad.factIds.includes(f.id));
  const qaPassed = isQaPassed(ad);
  const isFinal = ad.status === "final";
  const canSendChanges = selectedTags.length > 0 || changeNote.trim().length > 0;
  const hasPrev = index > 0;
  const hasNext = index < ads.length - 1;

  function toggleTag(tag: string) {
    setSelectedTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag],
    );
  }

  function submitChanges() {
    if (!ad || (selectedTags.length === 0 && !changeNote.trim())) return;
    onRequestChanges(ad.id, selectedTags, changeNote);
    setChangeFormOpen(false);
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B0C0B]/75 p-2 sm:p-5 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="demo-loupe-title"
        tabIndex={-1}
        className="flex max-h-[94vh] w-full max-w-[1140px] flex-col overflow-hidden rounded-2xl border border-[rgba(25,27,25,0.12)] bg-[#FFFFFF] shadow-2xl lg:h-[86vh] lg:flex-row"
      >
        {/* Left: Dark gallery stage showing full unclipped 4:5 ad edge-to-edge */}
        <div className="relative flex shrink-0 flex-col bg-[#0B0C0B] text-[#FBFAF7] lg:flex-1 lg:min-w-0">
          <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-2.5 text-[12px]">
            <span className="font-mono text-[#FBFAF7]/75 tabular-nums">
              {index + 1} of {ads.length}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                aria-label="Previous ad"
                disabled={!hasPrev}
                onClick={() => hasPrev && onSelectId(ads[index - 1]!.id)}
                className="inline-flex min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 items-center justify-center rounded-lg border border-white/15 text-[#FBFAF7] transition-colors motion-reduce:transition-none hover:bg-white/10 disabled:opacity-30"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="Next ad"
                disabled={!hasNext}
                onClick={() => hasNext && onSelectId(ads[index + 1]!.id)}
                className="inline-flex min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 items-center justify-center rounded-lg border border-white/15 text-[#FBFAF7] transition-colors motion-reduce:transition-none hover:bg-white/10 disabled:opacity-30"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="flex flex-1 items-center justify-center p-4 sm:p-6 lg:p-8 min-h-0">
            {/* Constrained by both height and width at exact 4:5 aspect ratio so the ad is NEVER clipped */}
            <div className="w-full max-w-[300px] sm:max-w-[380px] lg:max-w-none lg:h-full lg:w-auto lg:max-h-[calc(86vh-110px)] aspect-[4/5]">
              <DemoArtwork
                ad={ad}
                priority
                sizes="(max-width: 1024px) 90vw, 520px"
                className="h-full w-full rounded-xl shadow-[0_24px_48px_rgba(0,0,0,0.45)]"
              />
            </div>
          </div>

          <div className="hidden items-center justify-between border-t border-white/10 px-4 py-2 text-[11px] text-[#FBFAF7]/55 lg:flex">
            <span className="font-mono">{ad.dimensions} · 4:5 static</span>
            <span className="flex items-center gap-3">
              <span><kbd className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[#FBFAF7]/80">←</kbd> <kbd className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[#FBFAF7]/80">→</kbd> navigate</span>
              <span><kbd className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[#FBFAF7]/80">A</kbd> approve</span>
              <span><kbd className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[#FBFAF7]/80">C</kbd> changes</span>
              <span><kbd className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[#FBFAF7]/80">R</kbd> reject</span>
              <span><kbd className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[#FBFAF7]/80">Esc</kbd> close</span>
            </span>
          </div>
        </div>

        {/* Right: Crisp editorial inspector */}
        <div className="flex flex-1 flex-col overflow-y-auto bg-[#FFFFFF] lg:w-[410px] lg:flex-none">
          <div className="flex items-start justify-between gap-3 border-b border-[rgba(25,27,25,0.08)] px-5 py-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex h-6 items-center rounded-full bg-[#F1EFEA] px-2.5 text-[11px] font-medium text-[#191B19]">
                  <span className="centred-label">{statusLabel(ad.status)}</span>
                </span>
                <span className="font-mono text-[11px] text-[#5E625E]">v{ad.version}</span>
                <span className="font-mono text-[11px] text-[#5E625E]">{ad.dimensions}</span>
              </div>
              <h2 id="demo-loupe-title" className="mt-1.5 text-[17px] font-semibold tracking-[-0.015em] text-[#191B19]">
                {ad.title}
              </h2>
              <p className="mt-0.5 text-[12px] text-[#5E625E]">
                {treatmentLabel(ad.treatment)}
                {product ? ` · ${product.name}` : ""}
              </p>
            </div>
            <button
              type="button"
              aria-label="Close review"
              onClick={onClose}
              className="inline-flex min-h-11 min-w-11 sm:min-h-9 sm:min-w-9 shrink-0 items-center justify-center rounded-lg border border-[rgba(25,27,25,0.08)] text-[#5E625E] transition-colors motion-reduce:transition-none hover:bg-[#FBFAF7] hover:text-[#191B19]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 space-y-5 px-5 py-4">
            {/* Primary decision actions */}
            <section aria-label="Review decision" className="space-y-2.5">
              {isFinal ? (
                <div className="rounded-xl border border-[#1F7A7E]/25 bg-[#1F7A7E]/8 px-3.5 py-3 text-[13px] text-[#191B19]">
                  <p className="font-medium text-[#1F7A7E]">Final ad · locked for export</p>
                  <p className="mt-0.5 text-[12px] text-[#5E625E]">
                    Approved finals are ready for ZIP export in Share and cannot be demoted.
                  </p>
                </div>
              ) : (
              <>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => onApprove(ad.id)}
                  className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-xl bg-[#191B19] px-3.5 text-[13px] font-medium text-[#FBFAF7] transition-colors motion-reduce:transition-none hover:bg-[#0B0C0B]"
                >
                  <Check className="h-4 w-4 text-[#85CED1]" />
                  <span className="centred-label">Approve</span>
                </button>
                <button
                  type="button"
                  onClick={() => setChangeFormOpen((v) => !v)}
                  className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-xl border border-[rgba(25,27,25,0.12)] bg-[#FFFFFF] px-3.5 text-[13px] font-medium text-[#191B19] transition-colors motion-reduce:transition-none hover:bg-[#FBFAF7]"
                >
                  <MessageSquare className="h-4 w-4 text-[#5E625E]" />
                  <span className="centred-label">Ask for changes</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {ad.status === "approved" && (
                  <button
                    type="button"
                    disabled={!qaPassed}
                    onClick={() => onPromoteToFinal(ad.id)}
                    className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#1F7A7E] px-3.5 text-[13px] font-medium text-white transition-colors motion-reduce:transition-none hover:bg-[#186366] disabled:cursor-not-allowed disabled:bg-[#E6E3DB] disabled:text-[#5E625E]"
                  >
                    <ShieldCheck className="h-4 w-4" />
                    <span className="centred-label">Promote to final</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onRefine(ad.id)}
                  className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-xl border border-[rgba(25,27,25,0.12)] bg-[#FBFAF7] px-3 text-[13px] font-medium text-[#191B19] transition-colors motion-reduce:transition-none hover:bg-[#F1EFEA]"
                >
                  <Sparkles className="h-3.5 w-3.5 text-[#1F7A7E]" />
                  <span className="centred-label">Refine draft</span>
                </button>
                <button
                  type="button"
                  onClick={() => onReject(ad.id)}
                  className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-xl border border-[rgba(25,27,25,0.1)] px-3 text-[13px] font-medium text-[#B83227] transition-colors motion-reduce:transition-none hover:bg-[#FCECEB]"
                >
                  <XCircle className="h-3.5 w-3.5" />
                  <span className="centred-label">Reject</span>
                </button>
              </div>

              {ad.status === "approved" && !qaPassed && (
                <p role="alert" className="rounded-xl border border-[#B83227]/20 bg-[#FCECEB] px-3 py-2 text-[12px] text-[#B83227]">
                  Promotion to final is blocked until critical QA checks pass.
                </p>
              )}
              </>
              )}

              {changeFormOpen && (
                <div className="space-y-3 rounded-xl border border-[rgba(25,27,25,0.1)] bg-[#FBFAF7] p-3.5">
                  <p className="text-[12px] font-medium text-[#191B19]">What needs changing?</p>
                  <div className="flex flex-wrap gap-1.5">
                    {QUICK_CHANGE_TAGS.map((tag) => {
                      const active = selectedTags.includes(tag);
                      return (
                        <button
                          key={tag}
                          type="button"
                          aria-pressed={active}
                          onClick={() => toggleTag(tag)}
                          className={`inline-flex min-h-9 items-center rounded-full border px-2.5 text-[12px] transition-colors motion-reduce:transition-none ${
                            active
                              ? "border-[#1F7A7E] bg-[#1F7A7E]/10 font-medium text-[#1F7A7E]"
                              : "border-[rgba(25,27,25,0.1)] bg-[#FFFFFF] text-[#5E625E] hover:text-[#191B19]"
                          }`}
                        >
                          <span className="centred-label">{tag}</span>
                        </button>
                      );
                    })}
                  </div>
                  <label className="block">
                    <span className="sr-only">Change note</span>
                    <textarea
                      rows={2}
                      value={changeNote}
                      onChange={(e) => setChangeNote(e.target.value)}
                      placeholder="Add a clear note for the next draft..."
                      className="w-full rounded-lg border border-[rgba(25,27,25,0.14)] bg-[#FFFFFF] px-3 py-2 text-[13px] text-[#191B19] placeholder:text-[#5E625E]/70"
                    />
                  </label>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setChangeFormOpen(false)}
                      className="inline-flex min-h-10 items-center rounded-lg px-3 text-[12px] font-medium text-[#5E625E] hover:text-[#191B19]"
                    >
                      <span className="centred-label">Cancel</span>
                    </button>
                    <button
                      type="button"
                      disabled={!canSendChanges}
                      onClick={submitChanges}
                      className="inline-flex min-h-10 items-center rounded-lg bg-[#191B19] px-3.5 text-[12px] font-medium text-[#FBFAF7] hover:bg-[#0B0C0B] disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <span className="centred-label">Send note</span>
                    </button>
                  </div>
                </div>
              )}

              {ad.status === "needs_changes" && (ad.changeNote || (ad.changeTags && ad.changeTags.length > 0)) && !changeFormOpen && (
                <div className="rounded-xl border border-[#B45309]/20 bg-[#FEF8EC] px-3 py-2.5 text-[12px] text-[#78350F]">
                  <p className="font-medium">Change request</p>
                  {ad.changeTags && ad.changeTags.length > 0 && (
                    <p className="mt-0.5 text-[11px]">{ad.changeTags.join(" · ")}</p>
                  )}
                  {ad.changeNote && <p className="mt-1">{ad.changeNote}</p>}
                </div>
              )}
            </section>

            {/* Automated QA checks */}
            <section className="space-y-2.5 border-t border-[rgba(25,27,25,0.08)] pt-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[12px] font-semibold uppercase tracking-[0.04em] text-[#5E625E]">
                  Automated checks
                </h3>
                {!isFinal && (
                <button
                  type="button"
                  onClick={() => onToggleQaFailure(ad.id)}
                  className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-[rgba(25,27,25,0.1)] px-2.5 text-[11px] font-medium text-[#5E625E] transition-colors motion-reduce:transition-none hover:bg-[#FBFAF7] hover:text-[#191B19]"
                >
                  <RefreshCw className="h-3 w-3" />
                  <span className="centred-label">
                    {qaPassed ? "Simulate failed check" : "Restore passing checks"}
                  </span>
                </button>
                )}
              </div>
              <ul className="space-y-1.5">
                {ad.qaChecks.map((check) => (
                  <li
                    key={check.label}
                    className="flex items-start gap-2.5 rounded-xl border border-[rgba(25,27,25,0.06)] bg-[#FBFAF7] px-3 py-2"
                  >
                    {check.passed ? (
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#1F7A7E]" />
                    ) : (
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#B83227]" />
                    )}
                    <div className="min-w-0">
                      <p className="text-[12px] font-medium text-[#191B19]">{check.label}</p>
                      <p className="text-[11px] text-[#5E625E]">{check.detail}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </section>

            {/* Sourced facts used */}
            <section className="space-y-2 border-t border-[rgba(25,27,25,0.08)] pt-4">
              <h3 className="text-[12px] font-semibold uppercase tracking-[0.04em] text-[#5E625E]">
                Sourced facts used
              </h3>
              {linkedFacts.length === 0 ? (
                <p className="text-[12px] text-[#5E625E]">Pure visual frame. No claim text used.</p>
              ) : (
                <ul className="space-y-2">
                  {linkedFacts.map((fact) => (
                    <li key={fact.id} className="rounded-xl border border-[rgba(25,27,25,0.06)] bg-[#FBFAF7] px-3 py-2.5">
                      <p className="text-[12px] leading-[1.4] text-[#191B19]">{fact.claim}</p>
                      <p className="mt-1 truncate font-mono text-[11px] text-[#1F7A7E]">{fact.sourceUrl}</p>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
