import { useRef } from "react";
import { Check, MessageSquare, X } from "lucide-react";
import { Logo } from "@/components/Logo";
import { DemoArtwork } from "./DemoArtwork.js";
import { statusLabel } from "./state.js";
import type { DemoAd, DemoShareLink } from "./types.js";
import { useDialogA11y } from "./useDialogA11y.js";

export function ClientPreviewModal({
  share,
  brandName,
  ads,
  onClose,
  onClientApprove,
  onClientRequestChanges,
}: {
  share: DemoShareLink | null;
  brandName: string;
  ads: DemoAd[];
  onClose: () => void;
  onClientApprove: (adId: string) => void;
  onClientRequestChanges: (adId: string) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const open = Boolean(share);
  useDialogA11y(open, dialogRef, onClose);

  if (!share) return null;

  const visibleAds = ads.filter((a) => a.status !== "rejected").slice(0, Math.max(1, share.adCount));

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B0C0B]/70 p-3 sm:p-6 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="demo-client-preview-title"
        tabIndex={-1}
        className="flex max-h-[90vh] w-full max-w-[960px] flex-col overflow-hidden rounded-2xl border border-[rgba(25,27,25,0.12)] bg-[#FBFAF7] shadow-2xl"
      >
        <div className="flex items-center justify-between gap-3 border-b border-[rgba(25,27,25,0.08)] bg-[#FFFFFF] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <Logo className="h-4 w-auto text-[#191B19]" dot="#1F7A7E" />
            <div className="min-w-0">
              <p className="text-[11px] font-medium uppercase tracking-[0.04em] text-[#1F7A7E]">
                Client review preview · no sign-in required
              </p>
              <h2 id="demo-client-preview-title" className="truncate text-[15px] font-semibold text-[#191B19]">
                {share.title}
              </h2>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close client preview"
            onClick={onClose}
            className="inline-flex min-h-11 min-w-11 sm:min-h-9 sm:min-w-9 shrink-0 items-center justify-center rounded-lg border border-[rgba(25,27,25,0.08)] text-[#5E625E] hover:bg-[#FBFAF7] hover:text-[#191B19]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          <p className="mb-4 text-[13px] text-[#5E625E]">
            Reviewing <strong className="font-medium text-[#191B19]">{brandName}</strong>. Decisions made here update the studio activity timeline in this demo.
          </p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {visibleAds.map((ad) => (
              <article
                key={ad.id}
                className="overflow-hidden rounded-2xl border border-[rgba(25,27,25,0.08)] bg-[#FFFFFF]"
              >
                <DemoArtwork ad={ad} sizes="(max-width: 640px) 92vw, 420px" />
                <div className="space-y-3 p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="truncate text-[14px] font-medium text-[#191B19]">{ad.title}</h3>
                    <span className="inline-flex h-6 shrink-0 items-center rounded-full bg-[#F1EFEA] px-2.5 text-[11px] font-medium text-[#191B19]">
                      <span className="centred-label">{statusLabel(ad.status)}</span>
                    </span>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => onClientApprove(ad.id)}
                      className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#191B19] px-3 text-[12px] font-medium text-[#FBFAF7] hover:bg-[#0B0C0B]"
                    >
                      <Check className="h-3.5 w-3.5 text-[#85CED1]" />
                      <span className="centred-label">Approve</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onClientRequestChanges(ad.id)}
                      className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-xl border border-[rgba(25,27,25,0.12)] bg-[#FFFFFF] px-3 text-[12px] font-medium text-[#191B19] hover:bg-[#FBFAF7]"
                    >
                      <MessageSquare className="h-3.5 w-3.5 text-[#5E625E]" />
                      <span className="centred-label">Request change</span>
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
