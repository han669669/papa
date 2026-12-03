import type { Treatment } from "@papa/domain";

interface SyntheticAdPreviewProps {
  id: string;
  brand: string;
  productName?: string;
  title: string;
  subtitle?: string;
  treatment: Treatment;
  directionIndex?: number;
  compact?: boolean;
}

type Sample = "coldbrew" | "matcha" | "serum" | "hydration" | "granola" | "oatlatte";

const ROTATION: Sample[] = ["coldbrew", "matcha", "serum", "hydration", "granola", "oatlatte"];
const LIGHT_TEXT: Record<Sample, boolean> = {
  coldbrew: true,
  matcha: true,
  granola: true,
  serum: false,
  hydration: false,
  oatlatte: false,
};

function matchSample(text: string): Sample | null {
  const lower = text.toLowerCase();
  const has = (...words: string[]) => words.some((w) => lower.includes(w));
  // Specific product names first, loose category words last: "Oat Granola" is granola, not an oat latte.
  if (has("serum", "skin")) return "serum";
  if (has("matcha")) return "matcha";
  if (has("cold brew")) return "coldbrew";
  if (has("granola")) return "granola";
  if (has("latte", "oat")) return "oatlatte";
  if (has("electrolyte", "sachet", "hydration")) return "hydration";
  if (has("snack", "cereal")) return "granola";
  if (has("coffee", "brew")) return "coldbrew";
  if (has("tea")) return "matcha";
  return null;
}

function hash(input: string): number {
  let h = 0;
  for (let i = 0; i < input.length; i += 1) h = (h * 31 + input.charCodeAt(i)) >>> 0;
  return h;
}

// Keyed on the brief, never on the item id: a final keeps the photograph of the draft it came from.
function pickSample(title: string, productName: string | undefined, directionIndex: number): Sample {
  const matched = (productName && matchSample(productName)) || matchSample(title);
  // A draft always shows the product of its brief. Only a brief with no known product rotates.
  return matched ?? ROTATION[(hash(title) + directionIndex) % ROTATION.length];
}

// One photograph per product, so each idea gets its own crop. Bottom-anchored: the pack stays in frame.
const FRAMINGS = [
  { transform: "none", transformOrigin: "50% 100%" },
  { transform: "scale(1.22)", transformOrigin: "20% 100%" },
  { transform: "scale(1.22)", transformOrigin: "80% 100%" },
  { transform: "scale(1.4)", transformOrigin: "50% 85%" },
  { transform: "scale(1.22) scaleX(-1)", transformOrigin: "50% 100%" },
];

/** Demo-only stand-in for a rendered ad: a sample photograph with the brief's text set over it. */
export function SyntheticAdPreview({
  brand,
  productName,
  title,
  subtitle,
  treatment,
  directionIndex = 0,
  compact = false,
}: SyntheticAdPreviewProps) {
  const sample = pickSample(title, productName, directionIndex);
  const light = LIGHT_TEXT[sample];
  const showCopy = treatment === "headline";

  return (
    <div className={`relative h-full w-full overflow-hidden bg-[#1B1C1A] ${light ? "text-white" : "text-[#191B19]"}`}>
      <img
        src={`/samples/${sample}-800.webp`}
        srcSet={`/samples/${sample}-480.webp 480w, /samples/${sample}-800.webp 800w`}
        sizes={compact ? "(min-width: 1024px) 280px, 50vw" : "(min-width: 768px) 520px, 100vw"}
        alt=""
        loading="lazy"
        decoding="async"
        className="absolute inset-0 h-full w-full object-cover"
        style={FRAMINGS[directionIndex % FRAMINGS.length]}
      />
      {light && showCopy && <div className="absolute inset-x-0 top-0 h-1/2 bg-gradient-to-b from-black/45 to-transparent" />}
      <div className={compact ? "relative p-4" : "relative p-7"}>
        <div className={`flex items-center justify-between gap-2 uppercase tracking-[0.16em] opacity-80 ${compact ? "text-[9px]" : "text-[11px]"}`}>
          <span className="truncate">{brand}</span>
          <span className="shrink-0">{treatment}</span>
        </div>
        {showCopy && (
          <div className={compact ? "mt-3" : "mt-5"}>
            <p
              dir="auto"
              className={
                compact
                  ? "line-clamp-3 break-words text-[17px] font-medium leading-[1.08] tracking-[-0.035em]"
                  : "line-clamp-3 break-words text-[30px] font-medium leading-[1.05] tracking-[-0.04em]"
              }
            >
              {title}
            </p>
            {subtitle && (
              <p dir="auto" className={`line-clamp-2 opacity-75 ${compact ? "mt-1 text-[11px]" : "mt-2 text-[14px]"}`}>
                {subtitle}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
