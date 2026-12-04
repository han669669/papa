// The Papa. logotype. Letters use currentColor; the full stop uses `dot`.
export function Logo({ className, dot = "#1F7A7E" }: { className?: string; dot?: string }) {
  return (
    <svg className={className} viewBox="0 0 336 128" fill="currentColor" fillRule="evenodd" aria-hidden="true">
      <rect x="0" y="0" width="23" height="100" /><path d="M22 0H38A31 31 0 0 1 38 62H22Z M23 23H38A8 8 0 0 1 38 39H23Z" /><path d="M74 64a36 36 0 1 0 72 0a36 36 0 1 0 -72 0ZM97 64a13 13 0 1 0 26 0a13 13 0 1 0 -26 0Z" /><rect x="123" y="28" width="23" height="72" /><path d="M151 64a36 36 0 1 0 72 0a36 36 0 1 0 -72 0ZM174 64a13 13 0 1 0 26 0a13 13 0 1 0 -26 0Z" /><rect x="151" y="28" width="23" height="100" /><path d="M228 64a36 36 0 1 0 72 0a36 36 0 1 0 -72 0ZM251 64a13 13 0 1 0 26 0a13 13 0 1 0 -26 0Z" /><rect x="277" y="28" width="23" height="72" />
      <circle cx="323" cy="87" r="13" fill={dot} />
    </svg>
  );
}
