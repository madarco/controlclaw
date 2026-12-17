"use client";

import { useId } from "react";

/**
 * The ControlClaw mark: a blue shield with three claw marks (the nav logo of theme/Home v6.html).
 * The one source of the logo: the homepage, the login and invite pages, the MCP sign-in shell and
 * the docs nav all render this component. The favicons in public/ are the same drawing.
 */
export function BrandMark({ className, size = 28 }: { className?: string; size?: number }) {
  // One gradient per instance: a shared id breaks every copy when the first one is hidden. This is a
  // client component so each copy gets its own id: the docs nav renders one server element twice.
  const gradient = `brand-mark-${useId().replace(/:/g, "")}`;
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="oklch(0.6 0.18 265)" />
          <stop offset="1" stopColor="oklch(0.35 0.17 265)" />
        </linearGradient>
      </defs>
      <path d="M24 3 L42 10 L42 24 C42 34 34 42 24 45 C14 42 6 34 6 24 L6 10 Z" fill={`url(#${gradient})`} />
      <path d="M15 18 C18 23 20 28 19 34" stroke="white" strokeWidth={2.4} strokeLinecap="round" fill="none" />
      <path d="M22 15 C25 21 27 28 25 35" stroke="white" strokeWidth={2.4} strokeLinecap="round" fill="none" />
      <path d="M29 16 C32 22 33 28 31 34" stroke="white" strokeWidth={2.4} strokeLinecap="round" fill="none" />
    </svg>
  );
}
