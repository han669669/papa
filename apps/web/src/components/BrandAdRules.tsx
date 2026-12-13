import { useState, type FormEvent } from "react";
import { ExcludedPhrasesSchema, type UpdateBrandInput } from "@papa/domain";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

type Rules = Pick<UpdateBrandInput, "noLogo" | "excludedPhrases">;

export function BrandAdRules({ brand, onSave }: { brand: Rules; onSave: (change: Rules) => Promise<void> }) {
  const [noLogo, setNoLogo] = useState(brand.noLogo ?? false);
  const [lines, setLines] = useState(brand.excludedPhrases?.join("\n") ?? "");
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState("");

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const entries = lines.split(/\r?\n/).map((line, index) => ({ text: line.trim(), line: index + 1 }))
      .filter((entry) => entry.text);
    const phrases = ExcludedPhrasesSchema.safeParse(entries.map((entry) => entry.text));
    if (!phrases.success) {
      const issue = phrases.error.issues[0]!;
      const index = issue.path[0];
      if (typeof index === "number") {
        const reason = issue.code === "too_big" ? "Use up to 200 characters." : issue.message;
        setNote(`Line ${entries[index]!.line}. ${reason}`);
      } else {
        setNote("Use up to 50 lines.");
      }
      return;
    }
    const change: Rules = {};
    if (noLogo !== (brand.noLogo ?? false)) change.noLogo = noLogo;
    const text = phrases.data.join("\n");
    if (text !== (brand.excludedPhrases?.join("\n") ?? "")) change.excludedPhrases = phrases.data;
    setSaving(true);
    try {
      if (Object.keys(change).length) await onSave(change);
      setLines(text);
      setNote("Ad settings saved.");
    } catch {
      setNote("Couldn’t save the ad settings. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={save} className="mt-4 min-w-0 space-y-3 rounded-[20px] bg-secondary p-5">
      <h2 className="text-[17px] font-medium">Brand rules</h2>
      <label className="flex min-h-11 cursor-pointer items-center gap-2.5 text-[13px]">
        <Checkbox checked={noLogo} disabled={saving} className="size-5"
          onCheckedChange={(checked) => { setNoLogo(checked); setNote(""); }} />
        This brand has no logo
      </label>
      {noLogo && <p className="text-xs text-muted-foreground">New drafts will skip any saved logos. Clear the tick to use them again.</p>}
      <Label htmlFor="excluded-phrases">Words to leave out</Label>
      <p id="phrase-help" className="text-xs text-muted-foreground">
        Add one word or phrase per line. Papa. checks headlines and sublines for these words, even in capitals.
      </p>
      <Textarea id="excluded-phrases" aria-describedby="phrase-help" rows={4} disabled={saving} value={lines}
        onChange={(event) => { setLines(event.target.value); setNote(""); }} />
      <div className="flex items-center justify-end gap-3">
        <span role="status" className="text-[13px]">{note}</span>
        <Button type="submit" disabled={saving} variant="secondary" size="default" className="shrink-0 max-sm:min-h-11">Save</Button>
      </div>
    </form>
  );
}
