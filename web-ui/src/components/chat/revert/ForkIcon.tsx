/** "Branch off": the Fork glyph, drawn like a lucide icon. */
export function ForkIcon({ size }: { size: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M4 3v18" />
      <path d="M4 20a11 11 0 0 1 11-11h5" />
      <path d="m16 5 4 4-4 4" />
    </svg>
  );
}
