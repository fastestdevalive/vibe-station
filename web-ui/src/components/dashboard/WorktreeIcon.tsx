/**
 * Worktree glyph: Material "account_tree" (outlined), the same icon the mobile app draws for a worktree on its
 * dashboard. Inline so the web UI takes no icon-font dependency; colour comes from `currentColor`.
 */
export function WorktreeIcon({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      className={className}
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      <path
        fillRule="evenodd"
        d="M22 11V3h-7v3H9V3H2v8h7V8h2v10h4v3h7v-8h-7v3h-2V8h2v3h7zM7 9H4V5h3v4zm10 6h3v4h-3v-4zm0-10h3v4h-3V5z"
      />
    </svg>
  );
}
