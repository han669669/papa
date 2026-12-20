import { useEffect, useRef, useState, type FormEvent } from "react";
import { X } from "lucide-react";
import type { DemoFact, DemoProduct, DemoTreatment } from "./types.js";
import { useDialogA11y } from "./useDialogA11y.js";

export function NewBriefModal({
  open,
  brandName,
  products,
  facts,
  onClose,
  onSubmit,
}: {
  open: boolean;
  brandName: string;
  products: DemoProduct[];
  facts: DemoFact[];
  onClose: () => void;
  onSubmit: (input: {
    briefName: string;
    productId: string;
    treatment: DemoTreatment;
    count: 2 | 4;
    factId?: string;
  }) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [briefName, setBriefName] = useState("");
  const [productId, setProductId] = useState(products[0]?.id ?? "");
  const [treatment, setTreatment] = useState<DemoTreatment>("headline");
  const [count, setCount] = useState<2 | 4>(2);
  const [factId, setFactId] = useState("");
  const [error, setError] = useState<string | null>(null);

  useDialogA11y(open, dialogRef, onClose);

  useEffect(() => {
    if (!open) return;
    setBriefName("");
    setProductId(products[0]?.id ?? "");
    setTreatment("headline");
    setCount(2);
    setFactId(facts[0]?.id ?? "");
    setError(null);
  }, [open, products, facts]);

  if (!open) return null;

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!briefName.trim()) {
      setError("Give the brief a short name.");
      return;
    }
    if (!productId) {
      setError("Select a product first.");
      return;
    }
    onSubmit({
      briefName: briefName.trim(),
      productId,
      treatment,
      count,
      factId: factId || undefined,
    });
    onClose();
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B0C0B]/65 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="demo-brief-title"
        tabIndex={-1}
        className="w-full max-w-[480px] rounded-2xl border border-[rgba(25,27,25,0.1)] bg-[#FFFFFF] shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-[rgba(25,27,25,0.08)] px-5 py-4">
          <div>
            <h2 id="demo-brief-title" className="text-[16px] font-semibold text-[#191B19]">
              New brief
            </h2>
            <p className="text-[12px] text-[#5E625E]">{brandName} · 4:5 paid-social drafts</p>
          </div>
          <button
            type="button"
            aria-label="Close new brief"
            onClick={onClose}
            className="inline-flex min-h-11 min-w-11 sm:min-h-9 sm:min-w-9 items-center justify-center rounded-lg border border-[rgba(25,27,25,0.08)] text-[#5E625E] hover:bg-[#FBFAF7] hover:text-[#191B19]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 px-5 py-4">
          <label className="block space-y-1.5">
            <span className="text-[12px] font-medium text-[#191B19]">Brief name</span>
            <input
              type="text"
              value={briefName}
              onChange={(e) => {
                setBriefName(e.target.value);
                if (error) setError(null);
              }}
              placeholder="e.g. Weekend Cold Brew Drop"
              className="min-h-11 w-full rounded-xl border border-[rgba(25,27,25,0.14)] bg-[#FFFFFF] px-3 text-[14px] text-[#191B19] placeholder:text-[#5E625E]/70"
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-[12px] font-medium text-[#191B19]">Product</span>
            <select
              value={productId}
              onChange={(e) => setProductId(e.target.value)}
              className="min-h-11 w-full rounded-xl border border-[rgba(25,27,25,0.14)] bg-[#FFFFFF] px-3 text-[14px] text-[#191B19]"
            >
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.packSize})
                </option>
              ))}
            </select>
          </label>

          <fieldset className="space-y-1.5">
            <legend className="text-[12px] font-medium text-[#191B19]">Kind of ad</legend>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  ["headline", "Image with headline", "Photo with editorial headline"],
                  ["wild", "Image only", "Clean product photography"],
                ] as const
              ).map(([id, label, desc]) => {
                const active = treatment === id;
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setTreatment(id)}
                    className={`rounded-xl border px-3 py-2.5 text-left transition-colors motion-reduce:transition-none ${
                      active
                        ? "border-[#1F7A7E] bg-[#1F7A7E]/8 text-[#191B19]"
                        : "border-[rgba(25,27,25,0.1)] bg-[#FFFFFF] text-[#5E625E] hover:bg-[#FBFAF7]"
                    }`}
                  >
                    <p className="text-[13px] font-medium text-[#191B19]">{label}</p>
                    <p className="mt-0.5 text-[11px] text-[#5E625E]">{desc}</p>
                  </button>
                );
              })}
            </div>
          </fieldset>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <fieldset className="space-y-1.5">
              <legend className="text-[12px] font-medium text-[#191B19]">Drafts</legend>
              <div className="grid grid-cols-2 gap-2">
                {([2, 4] as const).map((n) => {
                  const active = count === n;
                  return (
                    <button
                      key={n}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setCount(n)}
                      className={`inline-flex min-h-11 items-center justify-center rounded-xl border text-[13px] font-medium transition-colors motion-reduce:transition-none ${
                        active
                          ? "border-[#1F7A7E] bg-[#1F7A7E]/8 text-[#1F7A7E]"
                          : "border-[rgba(25,27,25,0.1)] bg-[#FFFFFF] text-[#5E625E] hover:text-[#191B19]"
                      }`}
                    >
                      <span className="centred-label">{n} drafts</span>
                    </button>
                  );
                })}
              </div>
            </fieldset>

            <label className="block space-y-1.5">
              <span className="text-[12px] font-medium text-[#191B19]">Sourced fact (optional)</span>
              <select
                value={factId}
                onChange={(e) => setFactId(e.target.value)}
                className="min-h-11 w-full rounded-xl border border-[rgba(25,27,25,0.14)] bg-[#FFFFFF] px-3 text-[13px] text-[#191B19]"
              >
                <option value="">None</option>
                {facts.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.claim.slice(0, 56)}{f.claim.length > 56 ? "..." : ""}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {error && (
            <p role="alert" className="text-[12px] text-[#B83227]">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 border-t border-[rgba(25,27,25,0.08)] pt-4">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex min-h-11 items-center rounded-xl px-4 text-[13px] font-medium text-[#5E625E] hover:text-[#191B19]"
            >
              <span className="centred-label">Cancel</span>
            </button>
            <button
              type="submit"
              className="inline-flex min-h-11 items-center rounded-xl bg-[#191B19] px-4 text-[13px] font-medium text-[#FBFAF7] hover:bg-[#0B0C0B]"
            >
              <span className="centred-label">Make drafts</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
