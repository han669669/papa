import type { ChangeCategory } from "@papa/domain";

/** The kinds of change a person can ask for, in the order they are shown. */
export const CHANGE_KINDS: ReadonlyArray<{ id: ChangeCategory; label: string }> = [
  { id: "composition", label: "Composition" },
  { id: "lighting", label: "Lighting" },
  { id: "colour", label: "Colour" },
  { id: "product_accuracy", label: "Product accuracy" },
  { id: "typography", label: "Typography" },
  { id: "headline", label: "Headline" },
  { id: "brand_fit", label: "Brand fit" },
  { id: "creative_direction", label: "Creative direction" },
];

export const changeKindLabel = (id: string): string => CHANGE_KINDS.find((kind) => kind.id === id)?.label ?? id;

/** One note for every kind picked: each kind is saved as its own change request. */
export const changePoints = (kinds: ChangeCategory[], note: string) =>
  kinds.map((category) => ({ category, ...(note.trim() ? { note: note.trim() } : {}) }));

/** Tap a kind to pick it, tap again to drop it. */
export function ChangeKindPicker({
  value,
  onChange,
}: {
  value: ChangeCategory[];
  onChange: (next: ChangeCategory[]) => void;
}) {
  return (
    <div role="group" aria-label="What is it about?" className="flex flex-wrap gap-2">
      {CHANGE_KINDS.map((kind) => {
        const picked = value.includes(kind.id);
        return (
          <button
            key={kind.id}
            type="button"
            aria-pressed={picked}
            onClick={() => onChange(picked ? value.filter((id) => id !== kind.id) : [...value, kind.id])}
            className={`inline-flex min-h-11 items-center justify-center rounded-full border px-4 text-[14px] font-medium transition-colors ${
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
