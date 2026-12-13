import type { ReactNode } from "react";

/**
 * The product mark: a replay arrow around a record dot. The same drawing as the extension icons
 * (public/icons, rendered from apps/viewer/public/favicon.svg) and the viewer's header.
 */
export function BrandMark({ size = 20 }: { size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden
      focusable="false"
    >
      <rect width="24" height="24" rx="5.5" fill="#2f5bd3" />
      <g
        transform="translate(4.2 4.2) scale(.65)"
        fill="none"
        stroke="#fff"
        strokeWidth="2.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
        <path d="M21 3v5h-5" />
      </g>
      <circle cx="12" cy="12" r="2.4" fill="#ff5f52" />
    </svg>
  );
}
