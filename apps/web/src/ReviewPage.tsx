import { useCallback, useEffect, useRef, useState } from "react";
import { readLiveAuthConfig } from "./lib/api-client.js";
import type { ChangeCategory } from "@papa/domain";
import { ChangeKindPicker, changePoints } from "@/components/ChangeKinds";
import { Logo } from "@/components/Logo";
import { Textarea } from "@/components/ui/textarea";

type Decision = "approved" | "changes_requested";

interface ReviewAd {
  id: string;
  stage: "draft" | "final";
  approvalState: string;
  imageUrl: string | null;
  imageVersion: string | null;
}

interface ReviewView {
  label: string;
  /** False on a view-only link. Missing means the link can decide. */
  canApprove?: boolean;
  batch: { title: string };
  creatives: ReviewAd[];
}

// Shown when the workspace runs with no API, so the demo link opens a real page.
const DEMO_VIEW: ReviewView = {
  label: "Demo",
  batch: { title: "Sample ads" },
  creatives: ["coldbrew", "oatlatte", "matcha"].map((name, index) => ({
    id: `demo-${name}`,
    stage: index === 0 ? "final" : "draft",
    approvalState: "pending",
    imageUrl: `/samples/${name}-800.webp`,
    imageVersion: "demo",
  })),
};

const STATE_LABEL: Record<string, string> = {
  approved: "Approved",
  changes_requested: "Changes asked",
};

export function ReviewPage({ token }: { token: string }) {
  const [apiUrl] = useState(() => readLiveAuthConfig()?.apiUrl ?? null);
  const [view, setView] = useState<ReviewView | null>(
    // A demo link has no server, so the link itself says if it is view-only.
    apiUrl ? null : { ...DEMO_VIEW, canApprove: !token.startsWith("papa_sh_demo_view_") },
  );
  const [missing, setMissing] = useState(false);
  const [index, setIndex] = useState(0);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState("");
  const [kinds, setKinds] = useState<ChangeCategory[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // Image versions that have finished loading. A client can decide only on an image they can see.
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(new Set());
  const rowRef = useRef<HTMLDivElement>(null);
  // When the image links were handed out. They last 60 seconds; an image that fails after that gets new links.
  const linksAt = useRef(0);
  const refreshing = useRef(false);

  const load = useCallback(async () => {
    if (!apiUrl) return;
    // Counted from before the request, so a slow answer never makes an old link look new.
    const askedAt = Date.now();
    try {
      const res = await fetch(`${apiUrl}/r/${encodeURIComponent(token)}`, { referrerPolicy: "no-referrer" });
      if (!res.ok) return setMissing(true);
      const data = (await res.json()) as ReviewView;
      linksAt.current = askedAt;
      setView({ ...data, creatives: data.creatives.filter((ad) => ad.imageUrl) });
    } catch {
      setMessage("Could not load. Check your connection, then reload.");
    }
  }, [apiUrl, token]);

  useEffect(() => {
    void load();
  }, [load]);

  const ads = view?.creatives ?? [];
  const ad = ads[Math.min(index, ads.length - 1)];

  function goTo(next: number) {
    const row = rowRef.current;
    const card = row?.children[next] as HTMLElement | undefined;
    if (row && card) row.scrollTo({ left: card.offsetLeft - row.offsetLeft, behavior: "smooth" });
  }

  function onScroll() {
    const row = rowRef.current;
    if (!row) return;
    const next = Math.round(row.scrollLeft / row.clientWidth);
    if (next !== index) {
      setIndex(next);
      setAsking(false);
      setNote("");
      setKinds([]);
      setMessage(null);
    }
  }

  async function decide(decision: Decision) {
    if (!ad || !view) return;
    const text = decision === "changes_requested" ? note.trim() : "";
    if (decision === "changes_requested" && !text && kinds.length === 0) return;
    if (apiUrl) {
      setBusy(true);
      try {
        const res = await fetch(`${apiUrl}/r/${encodeURIComponent(token)}/creatives/${ad.id}/decision`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          referrerPolicy: "no-referrer",
          body: JSON.stringify({
            decision,
            imageVersion: ad.imageVersion,
            ...(text ? { note: text } : {}),
            ...(decision === "changes_requested" && kinds.length ? { changes: changePoints(kinds, text) } : {}),
          }),
        });
        if (res.status === 409) {
          await load();
          setMessage("This image changed. Look at the new one, then decide.");
          return;
        }
        if (!res.ok) {
          setMessage(res.status === 404 ? "This link is no longer active." : "Could not save. Try again.");
          return;
        }
      } catch {
        setMessage("Could not save. Try again.");
        return;
      } finally {
        setBusy(false);
      }
    }
    setView({
      ...view,
      creatives: view.creatives.map((item) => (item.id === ad.id ? { ...item, approvalState: decision } : item)),
    });
    setAsking(false);
    setNote("");
    setKinds([]);
    setMessage(null);
    const order = [...ads.slice(index + 1), ...ads.slice(0, index)];
    const nextOpen = order.find((item) => item.id !== ad.id && !STATE_LABEL[item.approvalState]);
    if (nextOpen) goTo(ads.indexOf(nextOpen));
  }

  const shell = "flex min-h-dvh flex-col bg-[#FBFAF7] text-[#191B19]";
  const wordmark = (
    <p>
      <Logo className="h-5 w-auto" />
      <span className="sr-only">Papa.</span>
    </p>
  );

  if (missing || (view && ads.length === 0)) {
    return (
      <main className={`${shell} items-center justify-center px-6 text-center`}>
        {wordmark}
        <h1 className="mt-6 text-[28px] font-medium leading-[1.1] tracking-[-0.04em]">
          {missing ? "This link is not active." : "Nothing to review yet."}
        </h1>
        <p className="mt-3 max-w-[22rem] text-[15px] text-[#6B6D66]">
          {missing ? "It expired or was switched off. Ask the sender for a new one." : "The ads are still being made. Try again later."}
        </p>
      </main>
    );
  }

  if (!view || !ad) {
    return (
      <main className={`${shell} items-center justify-center px-6 text-center`}>
        {wordmark}
        <p role="status" className="mt-4 text-[15px] text-[#6B6D66]">{message ?? "Loading"}</p>
      </main>
    );
  }

  const decided = STATE_LABEL[ad.approvalState];
  const canDecide = !busy && loaded.has(`${ad.id}:${ad.imageVersion}`);
  const done = ads.filter((item) => STATE_LABEL[item.approvalState]).length;

  return (
    <main className={shell}>
      <header className="mx-auto flex w-full max-w-[560px] items-center justify-between px-5 pt-5">
        {wordmark}
        <p className="text-[13px] text-[#6B6D66]">
          {done} of {ads.length} decided
        </p>
      </header>

      <div className="mx-auto w-full max-w-[560px] px-5 pt-6">
        <h1 dir="auto" className="text-[24px] font-medium leading-[1.1] tracking-[-0.035em]">{view.batch.title}</h1>
      </div>

      <div
        ref={rowRef}
        onScroll={onScroll}
        role="region"
        tabIndex={0}
        aria-label={`Ads to review. ${ads.length > 1 ? "Swipe or use the arrow keys to see the next one." : ""}`}
        className="mx-auto mt-4 flex w-full max-w-[560px] snap-x snap-mandatory overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {ads.map((item, i) => (
          <div key={item.id} className="w-full flex-none snap-center px-5">
            <img
              src={item.imageUrl!}
              alt={`Ad ${i + 1} of ${ads.length}, ${item.stage === "final" ? "final" : "draft"}`}
              draggable={false}
              onLoad={() => setLoaded((prev) => new Set(prev).add(`${item.id}:${item.imageVersion}`))}
              onError={() => {
                // Images that run out together ask once, not once each.
                if (refreshing.current || Date.now() - linksAt.current <= 55_000) return;
                refreshing.current = true;
                void load().finally(() => {
                  refreshing.current = false;
                });
              }}
              className="aspect-[4/5] w-full rounded-2xl bg-[#ECE9E2] object-cover"
            />
          </div>
        ))}
      </div>

      <div className="mx-auto flex w-full max-w-[560px] items-center justify-between px-5 pt-3">
        <p className="text-[13px] text-[#6B6D66]">
          {index + 1} of {ads.length} · {ad.stage === "final" ? "Final" : "Draft"}
          {decided ? ` · ${decided}` : ""}
        </p>
        {ads.length > 1 && (
          <div className="flex gap-1.5">
            <button
              type="button"
              aria-label="Previous ad"
              disabled={index === 0}
              onClick={() => goTo(index - 1)}
              className="flex h-11 w-11 items-center justify-center rounded-full bg-[#F1EFE9] text-[18px] transition-colors hover:bg-[#E6E3DB] disabled:opacity-35"
            >
              ←
            </button>
            <button
              type="button"
              aria-label="Next ad"
              disabled={index === ads.length - 1}
              onClick={() => goTo(index + 1)}
              className="flex h-11 w-11 items-center justify-center rounded-full bg-[#F1EFE9] text-[18px] transition-colors hover:bg-[#E6E3DB] disabled:opacity-35"
            >
              →
            </button>
          </div>
        )}
      </div>

      <div className="sticky bottom-0 mx-auto mt-auto w-full max-w-[560px] bg-[#FBFAF7] px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-4">
        {message && (
          <p role="alert" className="mb-3 text-[14px] text-[#B45309]">{message}</p>
        )}
        {!message && view.canApprove !== false && done === ads.length && (
          <p role="status" className="mb-3 text-center text-[14px] text-[#1F7A7E]">
            All {ads.length} decided. Thank you, the team can see your answers now.
          </p>
        )}
        {view.canApprove === false ? (
          <p className="py-3 text-center text-[14px] text-[#6B6D66]">This link is for viewing only.</p>
        ) : asking ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void decide("changes_requested");
            }}
            className="space-y-2"
          >
            <p className="text-[14px] text-[#6B6D66]">What is it about?</p>
            <ChangeKindPicker value={kinds} onChange={setKinds} />
            <label htmlFor="review-note" className="block pt-1 text-[14px] text-[#6B6D66]">What should change?</label>
            <Textarea
              id="review-note"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              maxLength={500}
              rows={3}
              autoFocus
              required={kinds.length === 0}
              className="block max-h-none min-h-24 rounded-2xl border-[#E6E3DB] bg-white p-3 text-[16px] leading-6 text-[#191B19]"
            />
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  setAsking(false);
                  setNote("");
                  setKinds([]);
                }}
                className="h-12 rounded-full bg-[#F1EFE9] text-[15px] font-medium">
                Back
              </button>
              <button type="submit" disabled={!canDecide || (kinds.length === 0 && !note.trim())} className="h-12 rounded-full bg-[#191B19] text-[15px] font-medium text-[#FBFAF7] disabled:opacity-50">
                Send
              </button>
            </div>
          </form>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={!canDecide}
              onClick={() => setAsking(true)}
              className="h-12 rounded-full bg-[#F1EFE9] text-[15px] font-medium transition-colors hover:bg-[#E6E3DB] active:scale-[0.98] disabled:opacity-50"
            >
              Ask for changes
            </button>
            <button
              type="button"
              disabled={!canDecide}
              onClick={() => void decide("approved")}
              className="h-12 rounded-full bg-[#191B19] text-[15px] font-medium text-[#FBFAF7] transition-colors hover:bg-black active:scale-[0.98] disabled:opacity-50"
            >
              Approve
            </button>
          </div>
        )}
      </div>
    </main>
  );
}
