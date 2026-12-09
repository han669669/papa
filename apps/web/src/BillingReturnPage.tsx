import { useEffect, useState } from "react";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { getStoredAccessToken, PapaApiClient, readLiveAuthConfig } from "./lib/api-client.js";

const POLL_MS = 3000;
const MAX_POLLS = 40;
/** Stripe's words for a plan that lets the workspace work. */
const ON = new Set(["trialing", "active"]);

/**
 * /billing/return: where Stripe's Checkout sends the Owner back. This page gives no plan and unlocks nothing.
 * It only asks Papa. whether Stripe's message has come, and says so.
 */
export function BillingReturnPage(props: { orgId: string | null }) {
  const { orgId } = props;
  const [state, setState] = useState<"waiting" | "on" | "slow" | "signed_out">("waiting");

  useEffect(() => {
    const config = readLiveAuthConfig();
    const token = getStoredAccessToken();
    if (!config || !token || !orgId) return setState("signed_out");
    const client = new PapaApiClient(config.apiUrl, token);
    let stopped = false;
    let polls = 0;
    let timer: number | undefined;
    const ask = async () => {
      polls += 1;
      try {
        const { billing } = await client.getBilling(orgId);
        if (stopped) return;
        if (billing && ON.has(billing.status)) return setState("on");
      } catch {
        // A read that failed is asked again.
      }
      if (stopped) return;
      if (polls >= MAX_POLLS) return setState("slow");
      timer = window.setTimeout(() => void ask(), POLL_MS);
    };
    void ask();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [orgId]);

  const title =
    state === "on" ? "Your plan is on" : state === "slow" ? "This is taking longer than usual" : state === "signed_out" ? "Sign in to see your plan" : "We are confirming your payment";
  const text =
    state === "on"
      ? "Thank you. Your workspace is ready."
      : state === "slow"
        ? "Your payment is safe with Stripe. Open your workspace in a few minutes. If the plan is not there, email han@heypapa.pro."
        : state === "signed_out"
          ? "Your payment is safe with Stripe. Sign in to open your workspace."
          : "This takes a few seconds. Keep this page open.";

  return (
    <div className="flex min-h-screen flex-col bg-[#0B0C0B]">
      <header className="mx-auto flex min-h-16 w-full max-w-[1320px] items-center px-4 py-3 text-[#FBFAF7] sm:px-8">
        <a href="/" aria-label="Papa." className="inline-flex h-11 items-center">
          <Logo className="h-5 w-auto" dot="#85CED1" />
        </a>
      </header>
      <div className="flex flex-1 flex-col rounded-t-[28px] bg-background">
        <main className="mx-auto w-full max-w-[440px] flex-1 px-4 py-10 sm:py-14">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground" aria-live="polite">
            {title}
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">{text}</p>
          {state !== "waiting" && (
            <Button className="mt-6" asChild>
              <a href={state === "signed_out" ? "/sign-in" : "/"}>{state === "signed_out" ? "Sign in" : "Open workspace"}</a>
            </Button>
          )}
        </main>
      </div>
    </div>
  );
}
