export const LETTERS =
  "M0 0H38A31 31 0 0 1 38 62H23V100H0ZM23 23V39H38A8 8 0 0 0 38 23ZM74 64a36 36 0 1 1 72 0a36 36 0 1 1 -72 0ZM97 64a13 13 0 1 0 26 0a13 13 0 1 0 -26 0ZM123 28H146V100H123ZM151 64a36 36 0 1 1 72 0a36 36 0 1 1 -72 0ZM174 64a13 13 0 1 0 26 0a13 13 0 1 0 -26 0ZM151 28H174V128H151ZM228 64a36 36 0 1 1 72 0a36 36 0 1 1 -72 0ZM251 64a13 13 0 1 0 26 0a13 13 0 1 0 -26 0ZM277 28H300V100H277Z";

// The Papa. logotype. Each letter is one solid path (no seams); letters use currentColor, the full stop uses `dot`.
export function Logo({ className, dot = "#1F7A7E" }: { className?: string; dot?: string }) {
  return (
    <svg className={className} viewBox="0 0 336 128" fill="currentColor" aria-hidden="true">
      <path d={LETTERS} />
      <circle cx="323" cy="87" r="13" fill={dot} />
    </svg>
  );
}
