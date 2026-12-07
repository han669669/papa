import { useState } from "react";
import { Button } from "@/components/ui/button";
import { removalDay } from "@/components/ClosedWorkspace";

export interface DeletedItem {
  id: string;
  kind: "brand" | "product" | "creative";
  itemId: string;
  label: string;
  deletedAt: string;
  removeAfter: string;
}

const KIND_LABEL: Record<DeletedItem["kind"], string> = { brand: "Brand", product: "Product", creative: "Ad" };

/** Why a delete or a restore was refused, in plain words. */
export function deletedItemFault(code: string | undefined): string {
  if (code === "busy") return "An image is being made. Try again when it is ready.";
  if (code === "parent_deleted") return "Restore its brand or product first.";
  if (code === "final_exists") return "This brief has a newer final. Delete that one first.";
  if (code === "forbidden") return "Only an Owner or Admin can do this.";
  if (code === "not_found") return "It is no longer here. Load the page again.";
  return "That did not work. Try again.";
}

/** A delete that asks once before it acts. `what` says what goes with the item. */
export function DeleteAsk(props: { label: string; what: string; onDelete: () => Promise<void>; className?: string; quiet?: boolean }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (!asking) {
    return (
      <div className={props.className}>
        <Button variant={props.quiet ? "ghost" : "destructive"} className={props.quiet ? "-mx-4 text-muted-foreground sm:mx-0" : undefined} onClick={() => setAsking(true)}>
          {props.label}
        </Button>
      </div>
    );
  }
  return (
    <div className={props.className}>
      <p className="text-[13px] text-muted-foreground" role="status">
        {note ?? `${props.what} Papa. keeps it for 30 days in Settings, under Recently deleted.`}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() => {
            setNote(null);
            setAsking(false);
          }}
        >
          Keep it
        </Button>
        <Button
          variant="destructive"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setNote(null);
            props.onDelete().catch((err: unknown) => {
              setBusy(false);
              setNote(deletedItemFault((err as { code?: string }).code));
            });
          }}
        >
          Delete
        </Button>
      </div>
    </div>
  );
}

function DeletedRow(props: { item: DeletedItem; onRestore: (item: DeletedItem) => Promise<void> }) {
  const { item } = props;
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 p-3.5">
      <div className="min-w-0">
        <p dir="auto" className="break-words text-[14px] font-medium [overflow-wrap:anywhere]">
          <span className="font-normal text-muted-foreground">{KIND_LABEL[item.kind]}: </span>
          {item.label}
        </p>
        <p className="text-[13px] text-muted-foreground" role={note ? "status" : undefined}>
          {note ?? `Removed for good on ${removalDay(item.removeAfter)}.`}
        </p>
      </div>
      <Button
        variant="primary"
        className="shrink-0"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setNote(null);
          props.onRestore(item).catch((err: unknown) => {
            setBusy(false);
            setNote(deletedItemFault((err as { code?: string }).code));
          });
        }}
      >
        Restore
      </Button>
    </div>
  );
}

/** The Settings list of brands, products and ads deleted in the last 30 days. */
export function RecentlyDeleted(props: { items: DeletedItem[]; canRestore: (item: DeletedItem) => boolean; onRestore: (item: DeletedItem) => Promise<void> }) {
  return (
    <div className="min-w-0 rounded-[20px] bg-secondary p-5 space-y-5">
      <div>
        <h2 className="text-[17px] font-medium tracking-[-0.01em]">Recently deleted</h2>
        <p className="text-[13px] text-muted-foreground">
          A deleted brand, product or ad is hidden at once. Papa. keeps it for 30 days, so you can restore it. Then it is removed for good.
        </p>
      </div>
      <div className="divide-y divide-border overflow-hidden rounded-2xl bg-card">
        {props.items.length === 0 ? (
          <p className="p-4 text-[13px] text-muted-foreground">Nothing was deleted in the last 30 days.</p>
        ) : (
          props.items.map((item) =>
            props.canRestore(item) ? (
              <DeletedRow key={item.id} item={item} onRestore={props.onRestore} />
            ) : (
              <div key={item.id} className="min-w-0 p-3.5">
                <p dir="auto" className="break-words text-[14px] font-medium [overflow-wrap:anywhere]">
                  <span className="font-normal text-muted-foreground">{KIND_LABEL[item.kind]}: </span>
                  {item.label}
                </p>
                <p className="text-[13px] text-muted-foreground">
                  Removed for good on {removalDay(item.removeAfter)}. An Owner or Admin can restore it.
                </p>
              </div>
            ),
          )
        )}
      </div>
    </div>
  );
}
