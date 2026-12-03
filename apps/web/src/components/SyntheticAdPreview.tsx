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

function matchSilhouette(text: string): "coldbrew" | "matcha" | "serum" | "sachet" | null {
  const lower = text.toLowerCase();
  if (lower.includes("serum") || lower.includes("skin")) return "serum";
  if (lower.includes("matcha") || lower.includes("tea")) return "matcha";
  if (lower.includes("latte") || lower.includes("oat") || lower.includes("electrolyte") || lower.includes("sachet")) {
    return "sachet";
  }
  if (lower.includes("cold brew") || lower.includes("coffee") || lower.includes("brew")) return "coldbrew";
  return null;
}

function pickVariant(
  id: string,
  title: string,
  productName: string | undefined,
  treatment: Treatment,
): "coldbrew" | "matcha" | "serum" | "sachet" {
  if (productName) {
    const fromProduct = matchSilhouette(productName);
    if (fromProduct) return fromProduct;
  }
  const fromBrief = matchSilhouette(`${id} ${title}`);
  if (fromBrief) return fromBrief;
  if (treatment === "wild") return "matcha";
  return "coldbrew";
}

const DIRECTION_ANGLES = [160, 135, 195, 115, 220];
const DIRECTION_ACCENTS = [
  "radial-gradient(circle at 22% 18%, rgba(255,255,255,0.14), transparent 55%)",
  "radial-gradient(circle at 78% 22%, rgba(255,255,255,0.16), transparent 55%)",
  "radial-gradient(circle at 50% 82%, rgba(255,255,255,0.12), transparent 60%)",
  "radial-gradient(circle at 18% 72%, rgba(54,89,207,0.18), transparent 55%)",
  "radial-gradient(circle at 82% 70%, rgba(212,175,112,0.16), transparent 55%)",
];

export function SyntheticAdPreview({
  id,
  brand,
  productName,
  title,
  subtitle,
  treatment,
  directionIndex = 0,
  compact = false,
}: SyntheticAdPreviewProps) {
  const variant = pickVariant(id, title, productName, treatment);
  const angle = DIRECTION_ANGLES[directionIndex % DIRECTION_ANGLES.length];
  const lighting = DIRECTION_ACCENTS[directionIndex % DIRECTION_ACCENTS.length];
  const themes = {
    serum: {
      canvas: `${lighting}, linear-gradient(${angle}deg, #EFEBE3 0%, #DFD8CB 55%, #CFC6B6 100%)`,
      ink: "#191B19",
      muted: "#4F4D47",
      tagBg: "rgba(25, 27, 25, 0.08)",
      plinth: "#C5BBAA",
    },
    coldbrew: {
      canvas: `${lighting}, linear-gradient(${angle}deg, #1E1813 0%, #3A291C 58%, #15120F 100%)`,
      ink: "#F5F3EE",
      muted: "rgba(245, 243, 238, 0.78)",
      tagBg: "rgba(245, 243, 238, 0.12)",
      plinth: "#251C14",
    },
    matcha: {
      canvas: `${lighting}, linear-gradient(${angle}deg, #16261C 0%, #264231 58%, #101C15 100%)`,
      ink: "#F5F3EE",
      muted: "rgba(245, 243, 238, 0.75)",
      tagBg: "rgba(245, 243, 238, 0.12)",
      plinth: "#1B3023",
    },
    sachet: {
      canvas: `${lighting}, linear-gradient(${angle}deg, #E8ECF6 0%, #D3DCF0 58%, #C1CEEA 100%)`,
      ink: "#191B19",
      muted: "#444B5C",
      tagBg: "rgba(25, 27, 25, 0.08)",
      plinth: "#B6C3E0",
    },
  } as const;

  const t = themes[variant];

  return (
    <div
      className="relative flex h-full w-full flex-col justify-between overflow-hidden"
      style={{ background: t.canvas, color: t.ink }}
    >
      <div className={compact ? "relative z-10 p-4 pb-0" : "relative z-10 p-6 pb-0"}>
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-[10px] font-semibold uppercase tracking-[0.14em] opacity-80">
            {brand}
          </span>
          <span
            className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em]"
            style={{ background: t.tagBg }}
          >
            {treatment}
          </span>
        </div>

        {treatment === "headline" && (
          <div className={compact ? "mt-3 space-y-1" : "mt-4 space-y-1.5"}>
            <p
              dir="auto"
              className={
                compact
                  ? "line-clamp-2 text-[17px] font-semibold leading-[1.15] tracking-[-0.02em]"
                  : "line-clamp-3 text-[24px] font-semibold leading-[1.12] tracking-[-0.025em]"
              }
            >
              {title}
            </p>
            {subtitle && (
              <p
                dir="auto"
                className={compact ? "line-clamp-2 text-[11px] leading-snug" : "line-clamp-2 text-[13px] leading-snug"}
                style={{ color: t.muted }}
              >
                {subtitle}
              </p>
            )}
          </div>
        )}
      </div>

      <div className="relative flex flex-1 items-end justify-center px-5 pb-4 pt-3">
        <div
          className="pointer-events-none absolute inset-x-0 bottom-0 h-[34%]"
          style={{
            background: `linear-gradient(180deg, transparent 0%, ${t.plinth} 100%)`,
            opacity: 0.7,
          }}
        />

        {variant === "coldbrew" && (
          <svg
            viewBox="0 0 220 260"
            className={compact ? "relative z-10 h-36 w-auto drop-shadow-xl" : "relative z-10 h-52 w-auto drop-shadow-2xl"}
            aria-hidden="true"
          >
            <ellipse cx="110" cy="242" rx="68" ry="10" fill="#000000" opacity="0.4" />
            <rect x="92" y="16" width="36" height="16" rx="3" fill="#191B19" />
            <rect x="95" y="32" width="30" height="32" fill="#2A1E15" />
            <path d="M64 102 C64 78 86 64 95 64 L125 64 C134 64 156 78 156 102 L156 226 C156 235 148 240 138 240 L82 240 C72 240 64 235 64 226 Z" fill="#1A120C" />
            <path d="M72 104 C72 88 86 74 96 74 L92 232 L76 232 Z" fill="#5A3E28" opacity="0.35" />
            <rect x="70" y="112" width="80" height="96" rx="2" fill="#F5F3EE" />
            <text x="110" y="138" textAnchor="middle" fontFamily="Plus Jakarta Sans, sans-serif" fontSize="10" fontWeight="700" letterSpacing="1.6" fill="#191B19">KOPI LAB</text>
            <line x1="82" y1="148" x2="138" y2="148" stroke="#DDDAD1" strokeWidth="1" />
            <text x="110" y="166" textAnchor="middle" fontFamily="Plus Jakarta Sans, sans-serif" fontSize="8" fontWeight="600" fill="#191B19">18H COLD BREW</text>
            <text x="110" y="180" textAnchor="middle" fontFamily="Plus Jakarta Sans, sans-serif" fontSize="6.5" fill="#585B55">SINGLE-ORIGIN ARABICA</text>
          </svg>
        )}

        {variant === "matcha" && (
          <svg
            viewBox="0 0 220 260"
            className={compact ? "relative z-10 h-40 w-auto drop-shadow-xl" : "relative z-10 h-56 w-auto drop-shadow-2xl"}
            aria-hidden="true"
          >
            <ellipse cx="110" cy="236" rx="74" ry="12" fill="#000000" opacity="0.42" />
            <rect x="56" y="72" width="108" height="24" rx="6" fill="#3D5944" />
            <rect x="58" y="94" width="104" height="136" rx="6" fill="#2E4735" />
            <rect x="64" y="96" width="22" height="130" fill="#507359" opacity="0.32" />
            <rect x="68" y="118" width="84" height="84" rx="2" fill="#F5F3EE" />
            <circle cx="110" cy="144" r="12" fill="#3B6B47" />
            <text x="110" y="174" textAnchor="middle" fontFamily="Plus Jakarta Sans, sans-serif" fontSize="9" fontWeight="700" letterSpacing="1.6" fill="#191B19">UJI WORKS</text>
            <text x="110" y="188" textAnchor="middle" fontFamily="Plus Jakarta Sans, sans-serif" fontSize="6.5" fill="#585B55">CEREMONIAL MATCHA</text>
          </svg>
        )}

        {variant === "sachet" && (
          <svg
            viewBox="0 0 220 260"
            className={compact ? "relative z-10 h-36 w-auto drop-shadow-lg" : "relative z-10 h-52 w-auto drop-shadow-xl"}
            aria-hidden="true"
          >
            <ellipse cx="110" cy="238" rx="72" ry="11" fill="#191B19" opacity="0.16" />
            <rect x="52" y="42" width="116" height="190" rx="10" fill="#3659CF" />
            <rect x="52" y="42" width="116" height="16" rx="4" fill="#2947AD" />
            <rect x="52" y="216" width="116" height="16" rx="4" fill="#2947AD" />
            <path d="M62 66 L158 66 L158 208 L62 208 Z" fill="#F5F3EE" opacity="0.96" />
            <text x="110" y="102" textAnchor="middle" fontFamily="Plus Jakarta Sans, sans-serif" fontSize="10" fontWeight="700" letterSpacing="1.8" fill="#191B19">KOPI LAB</text>
            <text x="110" y="130" textAnchor="middle" fontFamily="Plus Jakarta Sans, sans-serif" fontSize="12" fontWeight="700" fill="#3659CF">OAT LATTE PACK</text>
            <line x1="78" y1="144" x2="142" y2="144" stroke="#DDDAD1" strokeWidth="1" />
            <text x="110" y="164" textAnchor="middle" fontFamily="Plus Jakarta Sans, sans-serif" fontSize="7.5" fill="#585B55">6 PACK · READY TO POUR</text>
          </svg>
        )}

        {variant === "serum" && (
          <svg
            viewBox="0 0 220 260"
            className={compact ? "relative z-10 h-36 w-auto drop-shadow-lg" : "relative z-10 h-52 w-auto drop-shadow-xl"}
            aria-hidden="true"
          >
            <ellipse cx="110" cy="242" rx="64" ry="10" fill="#191B19" opacity="0.16" />
            <rect x="97" y="14" width="26" height="30" rx="12" fill="#232422" />
            <rect x="88" y="42" width="44" height="22" rx="3" fill="#D5D0C6" stroke="#A9A295" strokeWidth="1" />
            <path d="M68 88 C68 72 84 64 110 64 C136 64 152 72 152 88 L152 224 C152 234 144 240 134 240 L86 240 C76 240 68 234 68 224 Z" fill="#8C5327" />
            <rect x="75" y="106" width="70" height="104" rx="2" fill="#F7F5F0" />
            <text x="110" y="132" textAnchor="middle" fontFamily="Plus Jakarta Sans, sans-serif" fontSize="9" fontWeight="700" letterSpacing="1.8" fill="#191B19">SOLA SKIN</text>
            <text x="110" y="160" textAnchor="middle" fontFamily="Plus Jakarta Sans, sans-serif" fontSize="8" fontWeight="600" fill="#191B19">BARRIER SERUM</text>
          </svg>
        )}
      </div>
    </div>
  );
}
