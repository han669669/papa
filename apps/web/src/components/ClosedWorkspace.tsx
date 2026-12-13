import { useState } from "react";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";

export interface ClosedOrg {
  id: string;
  name: string;
  slug: string;
  removeAfter: string;
}

/** The day a deleted workspace is removed for good, in plain words. */
export function removalDay(removeAfter: string): string {
  return new Date(removeAfter).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
}

/** One deleted workspace with its two choices: open it again, or remove it for good now. */
export function ClosedWorkspaceRow(props: {
  org: ClosedOrg;
  onRestore: (org: ClosedOrg) => Promise<void>;
  onRemove: (org: ClosedOrg) => Promise<void>;
}) {
  const { org } = props;
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const run = (act: (org: ClosedOrg) => Promise<void>) => {
    setBusy(true);
    setNote(null);
    act(org).catch(() => {
      setBusy(false);
      setNote("That did not work. Try again.");
    });
  };
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 p-3.5">
      <div className="min-w-0">
        <p className="truncate text-[14px] font-medium">{org.name}</p>
        <p className="text-[13px] text-muted-foreground" role={note || asking ? "status" : undefined}>
          {note ?? (asking ? "This cannot be undone. Every ad, photo and export goes. A plan that is still on ends now, with no refund." : `Removed for good on ${removalDay(org.removeAfter)}.`)}
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {asking ? (
          <>
            <Button variant="secondary" disabled={busy} onClick={() => setAsking(false)}>
              Keep it
            </Button>
            <Button variant="destructive" disabled={busy} onClick={() => run(props.onRemove)}>
              Remove for good
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                setNote(null);
                setAsking(true);
              }}
            >
              Remove now
            </Button>
            <Button variant="primary" disabled={busy} onClick={() => run(props.onRestore)}>
              Restore
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

/** The screen of a person whose only workspace is deleted: restore it, remove it now, or start a new one. */
export function ClosedWorkspace(props: {
  account: React.ReactNode;
  orgs: ClosedOrg[];
  onRestore: (org: ClosedOrg) => Promise<void>;
  onRemove: (org: ClosedOrg) => Promise<void>;
  onStartNew: () => Promise<void>;
  onSignOut: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  return (
    <div className="flex min-h-screen flex-col bg-[#0B0C0B]">
      <header className="mx-auto flex min-h-16 w-full max-w-[1320px] items-center justify-between px-4 py-3 text-[#FBFAF7] sm:px-8">
        <Logo className="h-5 w-auto" dot="#85CED1" />
        <Button variant="ghost" size="compact" className="text-[#FBFAF7]" onClick={props.onSignOut}>
          Sign out
        </Button>
      </header>
      <div className="flex flex-1 flex-col rounded-t-[28px] bg-background">
        <main className="mx-auto w-full max-w-[560px] flex-1 px-4 py-10 sm:py-14">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Your workspace is deleted</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Nobody can open it. Papa. keeps it for 30 days, so you can restore it. Its provider keys are gone: add them again after a restore.
          </p>
          <div className="mt-8 divide-y divide-border overflow-hidden rounded-2xl bg-secondary">
            {props.orgs.map((org) => (
              <ClosedWorkspaceRow key={org.id} org={org} onRestore={props.onRestore} onRemove={props.onRemove} />
            ))}
          </div>
          <div className="mt-8">
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                setNote(null);
                props.onStartNew().catch(() => {
                  setBusy(false);
                  setNote("That did not work. Try again.");
                });
              }}
            >
              Start a new workspace
            </Button>
            {note && (
              <p className="mt-2 text-[13px] text-muted-foreground" role="status">
                {note}
              </p>
            )}
          </div>
          <div className="mt-8">{props.account}</div>
        </main>
      </div>
    </div>
  );
}
