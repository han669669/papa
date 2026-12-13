import type { RejectKind } from "@papa/domain";

/** Why a person rejected a draft, in the order they are shown. Optional: Papa keeps them for learning. */
export const REJECT_KIND_LABELS: ReadonlyArray<{ id: RejectKind; label: string }> = [
  { id: "label", label: "Label wrong" },
  { id: "ai_look", label: "Looks AI-made" },
  { id: "weak_idea", label: "Weak idea" },
  { id: "words", label: "Words" },
  { id: "product_shape", label: "Product size or shape" },
  { id: "other", label: "Other" },
];

export const rejectKindLabel = (id: string): string => REJECT_KIND_LABELS.find((kind) => kind.id === id)?.label ?? id;

/** Tap a reason to pick it, tap again to drop it. */
export function RejectKindPicker({
  value,
  onChange,
  disabled,
}: {
  value: RejectKind[];
  onChange: (next: RejectKind[]) => void;
  disabled?: boolean;
}) {
  return (
    <div role="group" aria-label="Why? (optional)" className="flex flex-wrap gap-2">
      {REJECT_KIND_LABELS.map((kind) => {
        const picked = value.includes(kind.id);
        return (
          <button
            key={kind.id}
            type="button"
            aria-pressed={picked}
            disabled={disabled}
            onClick={() => onChange(picked ? value.filter((id) => id !== kind.id) : [...value, kind.id])}
            className={`inline-flex min-h-11 items-center justify-center rounded-full border px-4 text-[14px] font-medium transition-colors disabled:opacity-60 ${
              picked
                ? "border-[#191B19] bg-[#191B19] text-[#FBFAF7]"
                : "border-[#E6E3DB] bg-white text-[#191B19] hover:border-[#191B19]"
            }`}
          >
            <span className="centred-label">{kind.label}</span>
          </button>
        );
      })}
    </div>
  );
}
