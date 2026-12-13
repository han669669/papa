import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { ChangeCategory, ShareDecisionInput } from "@papa/domain";
import { ApiRequestError, PapaApiClient, type ReviewAd } from "@/lib/api-client";
import { ChangeKindPicker, changePoints } from "./ChangeKinds";
import { Dropdown } from "./Dropdown";
import { Logo } from "./Logo";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

export function ClientReview({ orgId, apiUrl, accessToken, workspacePicker, account, openAccount, onSignOut }: {
  orgId: string;
  apiUrl: string;
  accessToken: string;
  workspacePicker: ReactNode;
  account: ReactNode;
  openAccount: boolean;
  onSignOut: () => void;
}) {
  const [settings, setSettings] = useState(openAccount);
  const api = useMemo(() => new PapaApiClient(apiUrl, accessToken), [apiUrl, accessToken]);
  const [view, setView] = useState<Awaited<ReturnType<PapaApiClient["review"]>>>();
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState("");

  useEffect(() => {
    // Fetch fresh links when returning from Account or opening a different brand.
    if (settings) return;
    let cancelled = false;
    setFailed(false);
    api.review(orgId).then(
      (data) => { if (!cancelled) setView(data); },
      () => { if (!cancelled) setFailed(true); },
    );
    return () => { cancelled = true; };
  }, [api, orgId, settings, selected]);

  const brands = view?.brands ?? [];
  const brandId = brands.find((brand) => brand.id === selected)?.id ?? brands[0]?.id;
  const ads = view?.creatives.filter((ad) => ad.brandId === brandId) ?? [];
  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="bg-[#0B0C0B] text-[#FBFAF7]">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 px-4 py-3 sm:px-8">
          <Logo className="h-5 w-auto" dot="#85CED1" />
          {workspacePicker}
          <nav className="flex gap-1 text-sm">
            <button className="flex min-h-11 items-center px-2" onClick={() => { setView(undefined); setSettings(!settings); }}>
              <span className="centred-label">{settings ? "Review" : "Account"}</span>
            </button>
            <button className="flex min-h-11 items-center px-2" onClick={onSignOut}>
              <span className="centred-label">Sign out</span>
            </button>
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-5xl space-y-6 px-4 py-8 sm:px-8">
        {settings ? account : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h1 className="text-3xl font-medium tracking-tight">Review</h1>
              {brands.length === 1 && <p className="min-w-0 [overflow-wrap:anywhere]">{brands[0]?.name}</p>}
              {brands.length > 1 && (
                <Dropdown ariaLabel="Brand" value={brandId ?? ""} onChange={(id) => { if (id !== brandId) { setView(undefined); setSelected(id); } }} showFullOptions
                  className="sm:w-72" triggerClassName="min-h-11 rounded-full"
                  options={brands.map((b) => ({ value: b.id, label: b.name }))} />
              )}
            </div>
            {failed ? (
              <p role="alert">Could not load your review. Reload the page to try again.</p>
            ) : !view ? (
              <p role="status">Loading ads…</p>
            ) : !brands.length ? (
              <p role="status">No brands assigned. Ask the team to choose your brands in People.</p>
            ) : !ads.length ? (
              <p role="status">There are no ads to review for this brand yet.</p>
            ) : (
              <div className="grid items-start gap-8 sm:grid-cols-2">
                {ads.map((ad) => (
                  <ReviewCard key={ad.id + ad.imageVersion} ad={ad} onDecide={async (input) => {
                    const { creative } = await api.decideReview(orgId, ad.id, input);
                    setView((prev) => prev && ({
                      ...prev,
                      creatives: prev.creatives.map((item) => item.id === ad.id ? { ...item, ...creative } : item),
                    }));
                  }} />
                ))}
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}

function ReviewCard({ ad, onDecide }: { ad: ReviewAd; onDecide: (input: ShareDecisionInput) => Promise<void> }) {
  const [image, setImage] = useState<"loading" | "ready" | "failed">("loading");
  const [asking, setAsking] = useState(false);
  const [kinds, setKinds] = useState<ChangeCategory[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  async function decide(decision: ShareDecisionInput["decision"]) {
    if (busy || image !== "ready" || !ad.canApprove) return;
    setBusy(true);
    setError("");
    try {
      await onDecide({
        decision, imageVersion: ad.imageVersion,
        ...(decision === "changes_requested" && note.trim() ? { note: note.trim() } : {}),
        ...(decision === "changes_requested" && kinds.length ? { changes: changePoints(kinds, note) } : {}),
      });
      setSaved(true);
      setAsking(false);
      setKinds([]);
      setNote("");
    } catch (err) {
      setError(err instanceof ApiRequestError && err.status === 409
        ? "This image changed. Reload the page and check the new image."
        : "Could not save your decision. Reload the page to check the ad.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="min-w-0 space-y-3">
      <h2 className="text-lg font-medium [overflow-wrap:anywhere]" dir="auto">{ad.briefTitle}</h2>
      {image === "failed" ? (
        <p role="alert">Could not load this image. Reload the page for a new link.</p>
      ) : (
        <img className="h-auto w-full rounded-2xl" src={ad.imageUrl}
          alt={`Ad for ${ad.briefTitle}`} referrerPolicy="no-referrer" onLoad={() => setImage("ready")} onError={() => setImage("failed")} />
      )}
      {saved && ad.approvalState === "approved" && <p role="status">Approved</p>}
      {ad.approvalState === "changes_requested" && <p role="status">Changes requested</p>}
      {error && <p role="alert">{error}</p>}
      {!ad.canApprove ? <p>This ad is for viewing only.</p> : asking ? (
        <form onSubmit={(event) => { event.preventDefault(); void decide("changes_requested"); }}>
          <fieldset className="min-w-0 space-y-3" disabled={busy}>
            <legend className="mb-3">What needs to change?</legend>
            <ChangeKindPicker value={kinds} onChange={setKinds} />
            <Textarea aria-label="Note for the team" placeholder="Add a note for the team" maxLength={500}
              value={note} onChange={(event) => setNote(event.target.value)} />
            <div className="flex flex-wrap gap-2">
              <Button type="submit" className="min-h-11" disabled={!note.trim() && !kinds.length}>Send request</Button>
              <Button type="button" className="min-h-11" variant="ghost" onClick={() => setAsking(false)}>Cancel</Button>
            </div>
          </fieldset>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button className="min-h-11" disabled={busy || image !== "ready"} onClick={() => void decide("approved")}>Approve</Button>
          <Button className="min-h-11" variant="secondary" disabled={busy || image !== "ready"} onClick={() => setAsking(true)}>Request changes</Button>
        </div>
      )}
    </article>
  );
}
