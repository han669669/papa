import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { ApiRequestError, PapaApiClient, type LiveAuthConfig } from "@/lib/api-client";
import { planSummary, type PlanState } from "@/lib/plan-summary";

/**
 * "Plan and billing" in Settings. It shows what Papa. keeps from Stripe's messages. A workspace with no plan
 * shows nothing here: buying from the app is not open. Card, invoices and cancel are on Stripe's own page.
 */
export function PlanAndBilling(props: { config: LiveAuthConfig; accessToken: string; orgId: string; isOwner: boolean }) {
  const { config, accessToken, orgId, isOwner } = props;
  const [billing, setBilling] = useState<PlanState | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    setBilling(null);
    new PapaApiClient(config.apiUrl, accessToken)
      .getBilling(orgId)
      .then((res) => !stale && setBilling(res.billing))
      // No answer: the card stays away. Nothing on this screen depends on it.
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [config, accessToken, orgId]);

  if (!billing) return null;
  const plan = planSummary(billing, isOwner);

  async function openStripe() {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      const { url } = await new PapaApiClient(config.apiUrl, accessToken).openBillingPortal(orgId);
      window.location.assign(url);
    } catch (err) {
      const code = err instanceof ApiRequestError ? err.code : undefined;
      setNote(code === "forbidden" ? "Only the Owner can do this." : code === "no_plan" ? "This workspace has no plan at Stripe." : "Stripe's page did not open. Try again.");
      setBusy(false);
    }
  }

  return (
    <div className="min-w-0 space-y-4 rounded-[20px] bg-secondary p-5">
      <div>
        <h2 className="text-[17px] font-medium tracking-[-0.01em]">Plan and billing</h2>
        <p className="text-[13px] text-muted-foreground">Stripe takes the payment and sends the receipts.</p>
      </div>
      <div className="rounded-2xl bg-card p-3.5">
        <p className="text-[15px] font-medium">{plan.name}</p>
        {plan.price && !plan.ended && <p className="text-[13px] text-muted-foreground">{plan.price}</p>}
        <p className={`mt-1 text-[13px] ${plan.needsCard ? "text-destructive" : "text-muted-foreground"}`} role={plan.needsCard ? "alert" : undefined}>
          {plan.state}
        </p>
      </div>
      {isOwner ? (
        <div>
          <Button variant={plan.needsCard ? "primary" : "secondary"} disabled={busy} onClick={() => void openStripe()}>
            {busy ? "One moment" : "Card, invoices and cancel"}
          </Button>
          <p className="mt-2 text-[13px] text-muted-foreground" role={note ? "alert" : undefined}>
            {note ?? "Opens Stripe's page."}
          </p>
        </div>
      ) : (
        <p className="text-[13px] text-muted-foreground">Only the Owner can change the plan or the card.</p>
      )}
    </div>
  );
}
