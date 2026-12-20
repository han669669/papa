import type { DemoAd } from "./types.js";

export function DemoArtwork({
  ad,
  sizes = "(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 33vw",
  className = "",
  priority = false,
}: {
  ad: DemoAd;
  sizes?: string;
  className?: string;
  priority?: boolean;
}) {
  return (
    <div
      className={`relative aspect-[4/5] w-full overflow-hidden bg-[#191B19] select-none ${className}`}
    >
      <img
        src={ad.image800}
        srcSet={`${ad.image480} 480w, ${ad.image800} 800w`}
        sizes={sizes}
        alt={ad.imageAlt}
        loading={priority ? "eager" : "lazy"}
        fetchPriority={priority ? "high" : "auto"}
        decoding="async"
        className="h-full w-full object-cover object-center"
      />
      {ad.treatment === "headline" && ad.headline && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-[#0B0C0B]/88 via-[#0B0C0B]/55 to-transparent px-4 pb-4 pt-14 text-[#FBFAF7]">
          <p className="text-[15px] font-semibold leading-[1.22] tracking-[-0.015em] sm:text-[16px]">
            {ad.headline}
          </p>
          {ad.subline && (
            <p className="mt-1 line-clamp-2 text-[12px] leading-[1.35] text-[#FBFAF7]/80">
              {ad.subline}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
