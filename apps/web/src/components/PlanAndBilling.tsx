import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { checkoutRefusal } from "@/components/StartPlan";
import { ApiRequestError, PapaApiClient, type LiveAuthConfig } from "@/lib/api-client";
import { RadioGroup, RadioItem } from "@/components/ui/radio-group";
import {
  canChange,
  changeCheck,
  changeRefusal,
  changeShows,
  CONFIRMING,
  EXTRA_BRAND_USD,
  brandPickWords,
  brandRoomWords,
  briefRoomWords,
  brandsNeedPick,
  type BrandRoom,
  houseSummary,
  MAX_EXTRA_BRANDS,
  pendingWords,
  PLANS,
  planSummary,
  previewWords,
  type ChangePreview,
  type HousePlan,
  type PlanState,
  type PlanTarget,
} from "@/lib/plan-summary";

/**
 * "Plan and billing" in Settings. It shows what Papa. keeps from Stripe's messages. A workspace with no plan
 * shows nothing here: buying from the app is not open. Card, invoices and cancel are on Stripe's own page.
 * The Owner changes the plan here: Stripe's amount and date are shown first, then one press makes the change.
 */
export function PlanAndBilling(props: { config: LiveAuthConfig; accessToken: string; orgId: string; isOwner: boolean }) {
  const { config, accessToken, orgId, isOwner } = props;
  const [billing, setBilling] = useState<PlanState | null>(null);
  const [house, setHouse] = useState<HousePlan | null>(null);
  const [brands, setBrands] = useState<BrandRoom | null>(null);
  const [briefLimit, setBriefLimit] = useState<number | null>(null);
  const [readOnly, setReadOnly] = useState(false);
  const [disputed, setDisputed] = useState(false);
  const room = [brandRoomWords(brands), briefRoomWords(briefLimit)].filter(Boolean).join(" ") || null;
  const picker = isOwner && brands && brandsNeedPick(brands) ? <BrandsToKeep {...props} room={brands} onRoom={setBrands} /> : null;
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    setBilling(null);
    setHouse(null);
    setBrands(null);
    setBriefLimit(null);
    setReadOnly(false);
    new PapaApiClient(config.apiUrl, accessToken)
      .getBilling(orgId)
      .then((res) => {
        if (stale) return;
        setBilling(res.billing);
        setHouse(res.house);
        setBrands(res.brands ?? null);
        setBriefLimit(res.briefs?.limit ?? null);
        setReadOnly(res.readOnly === true);
        setDisputed(res.disputed === true);
      })
      // No answer: the card stays away. Nothing on this screen depends on it.
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [config, accessToken, orgId]);

  /** After a change of the plan: the plan as it now is, and its numbers of brands and of briefs at a time. */
  function changed(next: PlanState | null) {
    setBilling(next);
    new PapaApiClient(config.apiUrl, accessToken)
      .getBilling(orgId)
      .then((res) => {
        setBrands(res.brands ?? null);
        setBriefLimit(res.briefs?.limit ?? null);
        setReadOnly(res.readOnly === true);
        setDisputed(res.disputed === true);
      })
      .catch(() => {
        setBrands(null);
        setBriefLimit(null);
      });
  }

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

  // The free plan comes first: a workspace that has it is charged nothing, whatever Stripe once said.
  if (house) {
    const free = houseSummary(house);
    return (
      <div className="min-w-0 space-y-4 rounded-[20px] bg-secondary p-5">
        <h2 className="text-[17px] font-medium tracking-[-0.01em]">Plan and billing</h2>
        <div className="rounded-2xl bg-card p-3.5">
          <p className="text-[15px] font-medium">{free.name}</p>
          <p className="mt-1 text-[13px] text-muted-foreground">{free.state}</p>
          {room && <p className="mt-1 text-[13px] text-muted-foreground">{room}</p>}
        </div>
        {picker}
        {/* A workspace that paid before keeps the way to its invoices at Stripe. */}
        {isOwner && billing && (
          <div>
            <Button variant="secondary" disabled={busy} onClick={() => void openStripe()}>
              {busy ? "One moment" : "Card and invoices"}
            </Button>
            <p className="mt-2 text-[13px] text-muted-foreground" role={note ? "alert" : undefined}>
              {note ?? "Opens Stripe's page."}
            </p>
          </div>
        )}
      </div>
    );
  }
  if (!billing) return null;
  const plan = planSummary(billing, isOwner, readOnly, disputed);
  const waits = !isOwner && billing.pending ? pendingWords(billing.pending) : null;

  return (
    <div className="min-w-0 space-y-4 rounded-[20px] bg-secondary p-5">
      <div>
        <h2 className="text-[17px] font-medium tracking-[-0.01em]">Plan and billing</h2>
        <p className="text-[13px] text-muted-foreground">Stripe takes the payment and sends the receipts.</p>
      </div>
      <div className="rounded-2xl bg-card p-3.5">
        <p className="text-[15px] font-medium">{plan.name}</p>
        {plan.price && <p className="text-[13px] text-muted-foreground">{plan.price}</p>}
        <p className={`mt-1 text-[13px] ${plan.needsCard ? "text-destructive" : "text-muted-foreground"}`} role={plan.needsCard ? "alert" : undefined}>
          {plan.state}
        </p>
        {room && !plan.ended && <p className="mt-1 text-[13px] text-muted-foreground">{room}</p>}
        {waits && <p className="mt-1 text-[13px] text-muted-foreground">{waits}</p>}
      </div>
      {!plan.ended && picker}
      {isOwner && billing.status === "canceled" && !disputed && <StartAgain {...props} />}
      {isOwner && !plan.ended && billing.pending && <PendingChange {...props} pending={billing.pending} onBilling={changed} />}
      {isOwner && !plan.ended && !billing.pending && canChange(billing) && <ChangePlan {...props} billing={billing} onBilling={changed} />}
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

const AGAIN: Array<{ plan: "solo" | "team" | "agency"; label: string }> = [
  { plan: "solo", label: "Start Solo" },
  { plan: "team", label: "Start Team" },
  { plan: "agency", label: "Start Agency" },
];

/** The Owner of a workspace whose plan ended starts a new one at Stripe's Checkout. No free trial: it had a plan before. */
function StartAgain(props: { config: LiveAuthConfig; accessToken: string; orgId: string }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function start(plan: "solo" | "team" | "agency") {
    if (busy) return;
    setBusy(plan);
    setNote(null);
    try {
      const { url } = await new PapaApiClient(props.config.apiUrl, props.accessToken).startCheckout(props.orgId, plan);
      window.location.assign(url);
    } catch (err) {
      // The plan came in another tab: the workspace is open.
      if (err instanceof ApiRequestError && err.code === "plan_exists") return window.location.reload();
      setNote(checkoutRefusal(err));
      setBusy(null);
    }
  }

  return (
    <div className="rounded-2xl bg-card p-3.5">
      <p className="text-[15px] font-medium">Start a plan again</p>
      <p className="mt-1 text-[13px] text-muted-foreground">{[...PLANS.values()].map((p) => `${p.name} US$${p.usd}`).join(", ")} a month, plus tax. Your work is as you left it.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        {AGAIN.map((item) => (
          <Button key={item.plan} variant={item.plan === "solo" ? "primary" : "secondary"} disabled={busy !== null} onClick={() => void start(item.plan)}>
            {busy === item.plan ? "One moment" : item.label}
          </Button>
        ))}
      </div>
      <p className="mt-2 text-[13px] text-muted-foreground" role={note ? "alert" : undefined}>
        {note ?? "Opens Stripe's Checkout."}
      </p>
    </div>
  );
}

/**
 * The Owner's pick of the brands that stay open, shown when too many are open or some are paused. A brand
 * that is not kept is paused, never deleted.
 */
function BrandsToKeep(props: { config: LiveAuthConfig; accessToken: string; orgId: string; room: BrandRoom; onRoom: (room: BrandRoom) => void }) {
  const { config, accessToken, orgId, room, onRoom } = props;
  const limit = room.limit ?? 0;
  const [list, setList] = useState<Array<{ id: string; name: string; pausedAt?: string | null }> | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    new PapaApiClient(config.apiUrl, accessToken)
      .listBrands(orgId)
      .then((res) => {
        if (stale) return;
        setList(res.brands);
        // Too many open: the Owner starts from none. Else: from the ones open now.
        const now = res.brands.filter((b) => !b.pausedAt).map((b) => b.id);
        setOpen(new Set(now.length > limit ? [] : now));
      })
      .catch(() => {
        if (!stale) setNote("The brands did not load. Open Settings again.");
      });
    return () => {
      stale = true;
    };
  }, [config, accessToken, orgId, limit]);

  async function save() {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      const res = await new PapaApiClient(config.apiUrl, accessToken).setOpenBrands(orgId, [...open]);
      // The pick is written: the list shows it without a second read that could fail.
      const at = new Date().toISOString();
      setList((was) => was && was.map((b) => ({ ...b, pausedAt: open.has(b.id) ? null : (b.pausedAt ?? at) })));
      onRoom(res.brands);
      setNote("Saved.");
    } catch (err) {
      const code = err instanceof ApiRequestError ? err.code : undefined;
      setNote(code === "brand_limit" ? "That is more brands than your plan has room for." : code === "forbidden" ? "Only the Owner can do this." : "The pick was not saved. Try again.");
    }
    setBusy(false);
  }

  const words = brandPickWords(room);
  const same = list !== null && list.every((b) => open.has(b.id) === !b.pausedAt);
  return (
    <div className="space-y-3 rounded-2xl bg-card p-3.5">
      <div>
        <p className="text-[15px] font-medium">{words.title}</p>
        <p className="text-[13px] text-muted-foreground">{words.line}</p>
      </div>
      {list && (
        <div>
          {list.map((b) => {
            const on = open.has(b.id);
            return (
              <label key={b.id} className="flex min-h-11 cursor-pointer items-center gap-3 text-sm text-foreground">
                <Checkbox
                  className="size-5"
                  checked={on}
                  disabled={busy || (!on && open.size >= limit)}
                  onCheckedChange={(next) => {
                    setNote(null);
                    setOpen((was) => {
                      const now = new Set(was);
                      if (next) now.add(b.id);
                      else now.delete(b.id);
                      return now;
                    });
                  }}
                />
                <span className="min-w-0 break-words">{b.name}</span>
                {b.pausedAt && <span className="ml-auto shrink-0 text-[13px] text-muted-foreground">Paused</span>}
              </label>
            );
          })}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button disabled={busy || !list || same || open.size > limit} onClick={() => void save()}>
          {busy ? "One moment" : "Keep these brands"}
        </Button>
        <p className="text-[13px] text-muted-foreground" aria-live="polite">
          {open.size} of {limit} picked
        </p>
      </div>
      {note && (
        <p className="text-[13px] text-muted-foreground" role="status">
          {note}
        </p>
      )}
    </div>
  );
}

type Shared = { config: LiveAuthConfig; accessToken: string; orgId: string; onBilling: (billing: PlanState | null) => void };

/**
 * After a change: the plan the API answered. When Stripe's message still has to bring it, Papa. is read again
 * for about half a minute, until `shows` says the change is there. False: it is not there yet.
 */
async function settle(
  client: PapaApiClient,
  orgId: string,
  answer: { billing?: PlanState | null; confirming?: boolean },
  onBilling: Shared["onBilling"],
  shows: (billing: PlanState) => boolean,
): Promise<boolean> {
  if (answer.billing) {
    onBilling(answer.billing);
    return true;
  }
  for (let n = 0; n < 10; n++) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const fresh = await client.getBilling(orgId).catch(() => null);
    if (fresh?.billing && shows(fresh.billing)) {
      onBilling(fresh.billing);
      return true;
    }
  }
  return false;
}

/** The change is made at Stripe and Papa. has not read it: no button, so no second change. */
function Confirming() {
  return (
    <div className="rounded-2xl bg-card p-3.5">
      <p className="text-[13px] text-muted-foreground" role="status">
        {CONFIRMING}
      </p>
    </div>
  );
}

/** A change that waits for the end of the paid month, with its undo. */
function PendingChange(props: Shared & { pending: NonNullable<PlanState["pending"]> }) {
  const { config, accessToken, orgId, pending, onBilling } = props;
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  async function undo() {
    if (busy) return;
    setBusy(true);
    setNote(null);
    const client = new PapaApiClient(config.apiUrl, accessToken);
    try {
      if (!(await settle(client, orgId, await client.undoPlanChange(orgId), onBilling, (now) => !now.pending))) setConfirming(true);
    } catch (err) {
      setNote(changeRefusal(err instanceof ApiRequestError ? err.code : undefined));
    }
    setBusy(false);
  }

  if (confirming) return <Confirming />;
  return (
    <div className="rounded-2xl bg-card p-3.5">
      <p className="text-[15px] font-medium">A change is set</p>
      <p className="text-[13px] text-muted-foreground">{pendingWords(pending)} Nothing is charged before that day.</p>
      <div className="mt-3">
        <Button variant="secondary" disabled={busy} onClick={() => void undo()}>
          {busy ? "One moment" : "Undo this change"}
        </Button>
      </div>
      {note && (
        <p className="mt-2 text-[13px] text-destructive" role="alert">
          {note}
        </p>
      )}
    </div>
  );
}

/** The Owner picks a plan and its extra brands, reads Stripe's amount and date, and makes the change with one press. */
function ChangePlan(props: Shared & { billing: PlanState }) {
  const { config, accessToken, orgId, billing, onBilling } = props;
  const current: PlanTarget = { plan: billing.plan, extraBrands: billing.extraBrands };
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<PlanTarget>(current);
  const [preview, setPreview] = useState<ChangePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  // The plan changed under this form, by this screen or by Stripe: start again from what it is now.
  useEffect(() => {
    setTarget({ plan: billing.plan, extraBrands: billing.extraBrands });
    setPreview(null);
    setOpen(false);
  }, [billing.plan, billing.extraBrands]);

  const check = changeCheck(current, target);
  const pick = (next: PlanTarget) => {
    setTarget(next);
    setPreview(null);
    setNote(null);
  };

  async function run(work: (client: PapaApiClient) => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      await work(new PapaApiClient(config.apiUrl, accessToken));
    } catch (err) {
      setNote(changeRefusal(err instanceof ApiRequestError ? err.code : undefined));
      // The amount is no longer the one shown: the Owner looks again.
      setPreview(null);
    }
    setBusy(false);
  }
  const look = () => run(async (client) => setPreview(await client.previewPlanChange(orgId, target)));
  const change = () =>
    run(async (client) => {
      if (!preview) return;
      const shown = await settle(client, orgId, await client.changePlan(orgId, target, preview), onBilling, (now) => changeShows(now, target));
      if (!shown) setConfirming(true);
      setPreview(null);
      setOpen(false);
    });

  if (confirming) return <Confirming />;
  if (!open) {
    return (
      <div>
        <Button variant="secondary" onClick={() => setOpen(true)}>
          Change the plan
        </Button>
      </div>
    );
  }

  const words = preview ? previewWords(target, preview) : null;
  return (
    <div className="space-y-3 rounded-2xl bg-card p-3.5">
      <p className="text-[15px] font-medium">Change the plan</p>
      {words ? (
        <>
          <div>
            <p className="text-[14px] font-medium">{words.title}</p>
            {words.lines.map((line) => (
              <p key={line} className="text-[13px] text-muted-foreground">
                {line}
              </p>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy} onClick={() => void change()}>
              {busy ? "One moment" : words.button}
            </Button>
            <Button variant="secondary" disabled={busy} onClick={() => setPreview(null)}>
              Back
            </Button>
          </div>
        </>
      ) : (
        <>
          <RadioGroup value={target.plan} onValueChange={(plan) => pick({ ...target, plan })} aria-label="Plan">
            {[...PLANS].map(([id, plan], index) => (
              <RadioItem key={id} index={index} value={id} label={id === billing.plan ? `${plan.name}, your plan` : `${plan.name}, US$${plan.usd} a month`} />
            ))}
          </RadioGroup>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="min-w-0">
              <p className="text-[14px] font-medium">Extra brands</p>
              <p className="text-[13px] text-muted-foreground">US${EXTRA_BRAND_USD} a month each</p>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="secondary" aria-label="One extra brand fewer" disabled={target.extraBrands <= 0} onClick={() => pick({ ...target, extraBrands: target.extraBrands - 1 })}>
                −
              </Button>
              <span className="w-8 text-center text-[15px] font-medium tabular-nums" aria-live="polite" aria-label={`${target.extraBrands} extra brands`}>
                {target.extraBrands}
              </span>
              <Button variant="secondary" aria-label="One extra brand more" disabled={target.extraBrands >= MAX_EXTRA_BRANDS} onClick={() => pick({ ...target, extraBrands: target.extraBrands + 1 })}>
                +
              </Button>
            </div>
          </div>
          {check === "one_at_a_time" && <p className="text-[13px] text-muted-foreground">Make one change at a time: first the plan, then the extra brands.</p>}
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy || check !== "ok"} onClick={() => void look()}>
              {busy ? "One moment" : "See the cost"}
            </Button>
            <Button variant="secondary" disabled={busy} onClick={() => setOpen(false)}>
              Close
            </Button>
          </div>
        </>
      )}
      {note && (
        <p className="text-[13px] text-destructive" role="alert">
          {note}
        </p>
      )}
    </div>
  );
}
