import { useState } from "react";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { ApiRequestError, EMAIL_CODE_REQUIRED, PapaApiClient, type LiveAuthConfig } from "@/lib/api-client";

type Plan = "solo" | "team" | "agency";

/** Why Checkout did not open, in plain words. */
export function checkoutRefusal(err: unknown): string {
  const code = err instanceof ApiRequestError ? err.code : undefined;
  if (code === EMAIL_CODE_REQUIRED) return "Type the code from your email to go on.";
  if (code === "forbidden") return "Only the Owner can start a plan.";
  if (code === "checkout_in_progress") return "A payment for this workspace is being confirmed. Try again in a few minutes.";
  return "Checkout did not open. Try again.";
}

/**
 * The one screen of a workspace that never had a plan. The Owner starts Stripe's Checkout from here; nothing
 * else of the workspace shows until Stripe's message brings the plan. A person who is not the Owner cannot buy.
 */
export function StartPlan(props: {
  account: React.ReactNode;
  config: LiveAuthConfig;
  accessToken: string;
  orgId: string;
  isOwner: boolean;
  /** Solo starts with its 30 days free. False for a workspace that Stripe or Papa. knew before: it pays from day one. */
  trial: boolean;
  /** The person's other workspaces, to open instead. */
  others: Array<{ id: string; name: string }>;
  onOpen: (orgId: string) => void;
  onSignOut: () => void;
}) {
  const { config, accessToken, orgId, isOwner, trial, others } = props;
  const [busy, setBusy] = useState<Plan | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function start(plan: Plan) {
    if (busy) return;
    setBusy(plan);
    setNote(null);
    try {
      const { url } = await new PapaApiClient(config.apiUrl, accessToken).startCheckout(orgId, plan);
      window.location.assign(url);
    } catch (err) {
      // The plan came in another tab: the workspace is open.
      if (err instanceof ApiRequestError && err.code === "plan_exists") return window.location.reload();
      setNote(checkoutRefusal(err));
      setBusy(null);
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-[#0B0C0B]">
      <header className="mx-auto flex min-h-16 w-full max-w-[1320px] items-center justify-between gap-3 px-4 py-3 text-[#FBFAF7] sm:px-8">
        <span aria-label="Papa." className="inline-flex h-11 items-center">
          <Logo className="h-5 w-auto" dot="#85CED1" />
        </span>
        <button
          type="button"
          onClick={props.onSignOut}
          className="inline-flex h-9 items-center rounded-[10px] border border-white/15 px-3.5 text-[14px] text-[#FBFAF7] transition-colors hover:border-white/40 focus-visible:outline-white"
        >
          <span className="centred-label">Sign out</span>
        </button>
      </header>
      <div className="flex flex-1 flex-col rounded-t-[28px] bg-background">
        <main className="mx-auto w-full max-w-[440px] flex-1 px-4 py-10 sm:py-14">
          {isOwner ? (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">{trial ? "Start your 30 days free" : "Start your plan"}</h1>
              <p className="mt-2 text-sm text-muted-foreground">
                {trial ? "Solo: 1 brand. Free for 30 days, then US$49 a month. Cancel any time." : "Solo: 1 brand. US$49 a month. Cancel any time."}
              </p>
              <Button className="mt-6" disabled={busy !== null} onClick={() => void start("solo")}>
                {busy === "solo" ? "One moment" : trial ? "Start 30 days free" : "Start Solo"}
              </Button>
              <p className="mt-2 text-[13px] text-muted-foreground" role={note ? "alert" : undefined}>
                {note ?? (trial ? "Opens Stripe's Checkout. A card is needed. One free trial per card." : "Opens Stripe's Checkout. This workspace has no free trial.")}
              </p>
              <p className="mt-6 text-sm text-muted-foreground">Need more brands? Upgrade any time, your work comes with you.</p>
              <div className="mt-8 rounded-[20px] bg-secondary p-5">
                <h2 className="text-[15px] font-medium">{trial ? "Or start on a bigger plan today" : "Or start on a bigger plan"}</h2>
                <p className="mt-1 text-[13px] text-muted-foreground">{trial ? "No free trial. " : ""}Team: 3 brands, US$129 a month. Agency: 10 brands, US$299 a month.</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button variant="secondary" disabled={busy !== null} onClick={() => void start("team")}>
                    {busy === "team" ? "One moment" : "Start Team"}
                  </Button>
                  <Button variant="secondary" disabled={busy !== null} onClick={() => void start("agency")}>
                    {busy === "agency" ? "One moment" : "Start Agency"}
                  </Button>
                </div>
              </div>
              <p className="mt-6 text-[13px] text-muted-foreground">Prices are in US dollars. Checkout may show your local money.</p>
            </>
          ) : (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">This workspace has no plan yet</h1>
              <p className="mt-2 text-sm text-muted-foreground">Only its Owner can start one. Ask them to sign in.</p>
            </>
          )}
          {others.length > 0 && (
            <div className="mt-8">
              <h2 className="text-[15px] font-medium">Your other workspaces</h2>
              <div className="mt-2 flex flex-wrap gap-2">
                {others.map((org) => (
                  <Button key={org.id} variant="secondary" onClick={() => props.onOpen(org.id)}>
                    {org.name}
                  </Button>
                ))}
              </div>
            </div>
          )}
          <div className="mt-8">{props.account}</div>
        </main>
      </div>
    </div>
  );
}
