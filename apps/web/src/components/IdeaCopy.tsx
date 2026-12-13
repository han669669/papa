import { copyForReview, matchingAccentWord, type BriefIdea, type CopyCase } from "@papa/domain";
import { Dropdown } from "@/components/Dropdown";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export type IdeaWords = Omit<BriefIdea, "scene" | "look">;

export function CopyReview({ words, colour }: { words: IdeaWords; colour?: string | null }) {
  const { headline, subline } = copyForReview(words, words.headlineCase, words.sublineCase);
  const accent = words.accentWord && matchingAccentWord(headline, words.accentWord.trim());
  if (!headline) return null;
  return (
    <div className="min-w-0 space-y-1 text-sm [overflow-wrap:anywhere]" aria-label="Copy review">
      <p className="text-xs text-muted-foreground">On the ad</p>
      <p className="font-semibold">{headline}</p>
      {subline && <p>{subline}</p>}
      {accent && colour && (
        <p className="text-xs text-muted-foreground">
          <span className="mr-1 inline-block size-3 rounded-full border align-middle" style={{ backgroundColor: colour }} />
          {accent} in {colour}
        </p>
      )}
    </div>
  );
}

export function IdeaCopy({
  number, headline, colour, value, onChange,
}: {
  number: number;
  headline: string;
  colour?: string | null;
  value: IdeaWords;
  onChange: (next: IdeaWords) => void;
}) {
  const id = `idea-${number}`;
  const words = { ...value, headline: value.headline?.trim() || headline.trim() };
  const accent = value.accentWord?.trim();
  const invalid = accent && !matchingAccentWord(words.headline, accent);
  return (
    <fieldset className="min-w-0 space-y-3 border-t border-border pt-3">
      <legend className="pr-2 text-sm font-medium">Idea {number}</legend>
      {number > 1 && (
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-headline`}>Headline</Label>
          <Input id={`${id}-headline`} className="max-sm:min-h-11" value={value.headline ?? ""} placeholder="Same as idea 1"
            minLength={2} maxLength={120} onChange={(e) => onChange({ ...value, headline: e.target.value })} />
        </div>
      )}
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-subline`}>Subline (optional)</Label>
        <Input id={`${id}-subline`} className="max-sm:min-h-11" value={value.subline ?? ""} maxLength={200}
          onChange={(e) => onChange({ ...value, subline: e.target.value })} />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {(["headlineCase", "sublineCase"] as const).map((field) => (
          <div className="min-w-0 space-y-1.5" key={field}>
            <Label htmlFor={`${id}-${field}`}>{field === "headlineCase" ? "Headline case" : "Subline case"}</Label>
            <Dropdown
              id={`${id}-${field}`}
              triggerClassName="max-sm:min-h-11"
              value={value[field] ?? "auto"}
              onChange={(choice) => onChange({ ...value, [field]: choice as CopyCase })}
              options={[
                { value: "auto", label: field === "headlineCase" ? "Auto (capitals)" : "Auto (as typed)" },
                { value: "upper", label: "Capitals" },
                { value: "as_typed", label: "As typed" },
              ]}
            />
          </div>
        ))}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-accent`}>Accent word (optional)</Label>
        <Input id={`${id}-accent`} className="max-sm:min-h-11" value={value.accentWord ?? ""} maxLength={120} disabled={!colour}
          aria-invalid={!!invalid} aria-describedby={`${id}-hint`}
          onChange={(e) => onChange({ ...value, accentWord: e.target.value })} />
        <p id={`${id}-hint`} className={invalid ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
          {invalid && "This word does not match the headline. "}
          {colour ? "Copy one headline word with its punctuation." : "Set a colour in Brands under Photos first."}
        </p>
      </div>
      <CopyReview words={words} colour={colour} />
    </fieldset>
  );
}
