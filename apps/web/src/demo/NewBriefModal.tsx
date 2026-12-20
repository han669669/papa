import { useEffect, useRef, useState } from "react";
import { Sparkles, X } from "lucide-react";
import type { DemoFact, DemoPhoto, DemoProduct, DemoTreatment } from "./types.js";
import { useDialogA11y } from "./useDialogA11y.js";

interface NewBriefModalProps {
  open: boolean;
  brandName: string;
  products: DemoProduct[];
  photos: DemoPhoto[];
  facts: DemoFact[];
  onClose: () => void;
  onSubmit: (input: {
    briefName: string;
    productId: string;
    treatment: DemoTreatment;
    count: 2 | 4;
    factId?: string;
  }) => void;
}

export function NewBriefModal({
  open,
  brandName,
  products,
  photos,
  facts,
  onClose,
  onSubmit,
}: NewBriefModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogA11y(open, dialogRef, onClose);

  const productsRef = useRef(products);
  productsRef.current = products;
  const photosRef = useRef(photos);
  photosRef.current = photos;

  const [briefName, setBriefName] = useState("");
  const [productId, setProductId] = useState(products[0]?.id ?? "");
  const [treatment, setTreatment] = useState<DemoTreatment>("headline");
  const [count, setCount] = useState<2 | 4>(2);
  const [factId, setFactId] = useState("");

  useEffect(() => {
    if (!open) return;
    const firstWithPhoto =
      productsRef.current.find((p) => photosRef.current.some((ph) => ph.productId === p.id)) ??
      productsRef.current[0];
    setBriefName("");
    setProductId(firstWithPhoto?.id ?? "");
    setTreatment("headline");
    setCount(2);
    setFactId("");
  }, [open]);

  if (!open) return null;

  const selectedProductHasPhoto = photos.some((ph) => ph.productId === productId);
  const canSubmit = Boolean(briefName.trim()) && Boolean(productId) && selectedProductHasPhoto;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    onSubmit({
      briefName: briefName.trim(),
      productId,
      treatment,
      count,
      factId: treatment === "headline" && factId ? factId : undefined,
    });
    onClose();
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-3 sm:p-6 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="New brief"
        tabIndex={-1}
        className="w-full max-w-[480px] rounded-2xl border border-[rgba(25,27,25,0.1)] bg-[#FFFFFF] p-5 sm:p-6 shadow-[0_28px_72px_rgba(11,12,11,0.28)] outline-none"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-medium uppercase tracking-[0.06em] text-[#1F7A7E]">
              {brandName} · New brief
            </p>
            <h2 className="mt-1 text-[20px] font-semibold tracking-[-0.02em] text-[#0B0C0B]">
              Create 4:5 ad drafts
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close new brief dialog"
            className="inline-flex h-11 w-11 sm:h-9 sm:w-9 items-center justify-center rounded-full border border-[rgba(25,27,25,0.1)] text-[#5E625E] hover:bg-[#FBFAF7] hover:text-[#0B0C0B]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          <div>
            <label htmlFor="demo-brief-name" className="block text-[12px] font-medium text-[#191B19]">
              Brief name
            </label>
            <input
              id="demo-brief-name"
              type="text"
              required
              value={briefName}
              onChange={(e) => setBriefName(e.target.value)}
              placeholder="e.g. Weekend Tasting Pack"
              className="mt-1.5 w-full min-h-11 rounded-xl border border-[rgba(25,27,25,0.14)] bg-[#FBFAF7] px-3.5 text-[14px] text-[#191B19] placeholder:text-[#7A7E7A] focus:border-[#1F7A7E] focus:bg-[#FFFFFF] focus:outline-none focus:ring-2 focus:ring-[#1F7A7E]/20"
            />
          </div>

          <div>
            <label htmlFor="demo-brief-product" className="block text-[12px] font-medium text-[#191B19]">
              Product
            </label>
            <select
              id="demo-brief-product"
              value={productId}
              onChange={(e) => setProductId(e.target.value)}
              className="mt-1.5 w-full min-h-11 rounded-xl border border-[rgba(25,27,25,0.14)] bg-[#FBFAF7] px-3.5 text-[14px] text-[#191B19] focus:border-[#1F7A7E] focus:bg-[#FFFFFF] focus:outline-none focus:ring-2 focus:ring-[#1F7A7E]/20"
            >
              {products.map((p) => {
                const hasPhoto = photos.some((ph) => ph.productId === p.id);
                return (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.packSize}){hasPhoto ? "" : " — no photo yet"}
                  </option>
                );
              })}
            </select>
            {!selectedProductHasPhoto && (
              <p className="mt-1.5 text-[12px] text-[#B45309]">
                Pick a product with a product photo in Brands so packaging matches accurately.
              </p>
            )}
          </div>

          <div>
            <span className="block text-[12px] font-medium text-[#191B19]">Kind of ad</span>
            <div className="mt-1.5 grid grid-cols-2 gap-2">
              {([
                ["headline", "Image with headline", "Product photo + legible feed copy"],
                ["wild", "Image only", "Pure 4:5 visual, no overlay text"],
              ] as const).map(([val, label, desc]) => {
                const active = treatment === val;
                return (
                  <button
                    key={val}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setTreatment(val)}
                    className={`min-h-11 rounded-xl border p-3 text-left transition-colors ${
                      active
                        ? "border-[#1F7A7E] bg-[#1F7A7E]/8 text-[#0B0C0B]"
                        : "border-[rgba(25,27,25,0.1)] bg-[#FFFFFF] text-[#5E625E] hover:bg-[#FBFAF7]"
                    }`}
                  >
                    <span className="block text-[13px] font-medium text-[#191B19]">{label}</span>
                    <span className="mt-0.5 block text-[11px] text-[#5E625E]">{desc}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <span className="block text-[12px] font-medium text-[#191B19]">Draft count</span>
              <div className="mt-1.5 grid grid-cols-2 gap-2">
                {([2, 4] as const).map((n) => {
                  const active = count === n;
                  return (
                    <button
                      key={n}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setCount(n)}
                      className={`inline-flex min-h-11 items-center justify-center rounded-xl border text-[13px] font-medium transition-colors ${
                        active
                          ? "border-[#0B0C0B] bg-[#0B0C0B] text-[#FBFAF7]"
                          : "border-[rgba(25,27,25,0.12)] bg-[#FFFFFF] text-[#191B19] hover:bg-[#FBFAF7]"
                      }`}
                    >
                      <span className="centred-label">{n} drafts</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {treatment === "headline" && (
              <div>
                <label htmlFor="demo-brief-fact" className="block text-[12px] font-medium text-[#191B19]">
                  Sourced fact (optional)
                </label>
                <select
                  id="demo-brief-fact"
                  value={factId}
                  onChange={(e) => setFactId(e.target.value)}
                  className="mt-1.5 w-full min-h-11 rounded-xl border border-[rgba(25,27,25,0.14)] bg-[#FBFAF7] px-3 text-[13px] text-[#191B19] focus:border-[#1F7A7E] focus:bg-[#FFFFFF] focus:outline-none focus:ring-2 focus:ring-[#1F7A7E]/20"
                >
                  <option value="">None</option>
                  {facts.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.claim.slice(0, 48)}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[rgba(25,27,25,0.08)]">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex min-h-11 items-center justify-center rounded-xl border border-[rgba(25,27,25,0.12)] bg-[#FFFFFF] px-4 text-[13px] font-medium text-[#191B19] hover:bg-[#FBFAF7]"
            >
              <span className="centred-label">Cancel</span>
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-xl bg-[#0B0C0B] px-5 text-[13px] font-medium text-[#FBFAF7] hover:bg-[#191B19] disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Sparkles className="h-3.5 w-3.5 text-[#85CED1]" aria-hidden="true" />
              <span className="centred-label">Make drafts</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
