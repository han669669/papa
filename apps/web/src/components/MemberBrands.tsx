import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { memberName } from "@/lib/activity";
import type { BrandSelection, PapaApiClient } from "@/lib/api-client";

export function MemberBrands({ api, orgId, member, brands, onSaved }: {
  api: PapaApiClient;
  orgId: string;
  member: { userSub: string; role: string; email: string; allBrands?: boolean; brandIds?: string[] };
  brands: { id: string; name: string; slug: string }[];
  onSaved: (selection: BrandSelection) => void;
}) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(true);
  const [ids, setIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reviewer = member.role === "client_reviewer";
  const label = reviewer || member.allBrands === false ? "Selected brands" : "All brands";
  const name = memberName(member.email);

  function changeOpen(next: boolean) {
    if (busy) return;
    setAll(!reviewer && member.allBrands !== false);
    setIds(member.brandIds ?? []);
    setError("");
    setOpen(next);
  }

  async function save() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const saved = await api.setMemberBrands(orgId, member.userSub, { allBrands: all, brandIds: all ? [] : ids });
      onSaved({ allBrands: saved.member.allBrands, brandIds: saved.member.brandIds });
      setOpen(false);
    } catch {
      setError("Could not confirm the change. Reload People and check the brands before trying again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button variant="secondary" className="min-h-11" aria-label={`${label} for ${name}`}>{label}</Button>
      </DialogTrigger>
      <DialogContent showCloseButton={false} className="max-h-[90dvh] overflow-y-auto bg-card [overflow-wrap:anywhere]">
        <DialogHeader>
          <DialogTitle>Brand access</DialogTitle>
          <DialogDescription>{name}</DialogDescription>
        </DialogHeader>
        <form className="min-w-0 space-y-4 text-sm" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          {!reviewer && <fieldset disabled={busy} className="min-w-0">
            <legend className="sr-only">Which brands can they use?</legend>
            {[true, false].map((value) => (
              <label key={String(value)} className="flex min-h-11 cursor-pointer items-center gap-3">
                <input type="radio" name="brand-access" checked={all === value} onChange={() => setAll(value)}
                  className="size-5 shrink-0 accent-[#1F7A7E]" />
                <span className="centred-label">{value ? "All brands" : "Selected brands"}</span>
              </label>
            ))}
          </fieldset>}
          {all ? (
            <p>They can use every brand in this workspace and add new ones.</p>
          ) : (
            <fieldset disabled={busy} className="min-w-0">
              <legend>{reviewer ? "They can only review ads for the brands you select." : "They can only use the brands you select."}</legend>
              {brands.map((brand) => (
                <label key={brand.id} className="flex min-h-11 cursor-pointer items-center gap-3">
                  <input type="checkbox" className="size-5 shrink-0 accent-[#1F7A7E]" checked={ids.includes(brand.id)}
                    onChange={(e) => setIds(e.target.checked ? [...ids, brand.id] : ids.filter((id) => id !== brand.id))} />
                  <span dir="auto" className="min-w-0">
                    {brand.name}{brands.some((b) => b.id !== brand.id && b.name === brand.name) && ` (${brand.slug})`}
                  </span>
                </label>
              ))}
              {!ids.length && <p role="status" className="mt-2">If you save now, they will have no brands.</p>}
            </fieldset>
          )}
          {error && <p role="alert">{error}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" className="min-h-11" disabled={busy} onClick={() => changeOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" className="min-h-11" disabled={busy}>Save</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
