"use client";

import Link from "next/link";
import { Button } from "@/components/ui/button";
import { ConsoleBrandMark } from "@/app/(dashboard)/components/ConsoleBrandMark";

interface ErrorPageProps {
  title: string;
  message: string;
  /** A short glyph above the title — "404", a lock, a warning. */
  icon?: string;
  primaryAction: {
    label: string;
    onClick: () => void;
  };
  secondaryAction?: {
    label: string;
    onClick: () => void;
  };
  showSecondaryAction?: boolean;
}

/**
 * What somebody sees when a page fails: a 404, a permission refusal, an unhandled error.
 *
 * It was the last screen still wearing the old identity — Geist, the old logo mark, a fixed
 * 502px card, a white background and a grey palette that had no dark mode and no phone width
 * (T-73). It is the console's own tokens now, so an error looks like the same product as the page
 * it replaced, in either theme and at any size.
 *
 * Deliberately plain: this renders when something has already gone wrong, so it uses no data, no
 * session and nothing that could throw a second time.
 */
export default function ErrorPage({
  title,
  message,
  icon,
  primaryAction,
  secondaryAction,
  showSecondaryAction = true,
}: ErrorPageProps) {
  return (
    <div className="flex min-h-screen w-full flex-col items-center justify-center bg-bg px-4 py-16">
      <Link href="/" className="mb-8 inline-flex items-center gap-2.5">
        <ConsoleBrandMark size={26} />
        <span className="text-[19px] font-semibold tracking-[-0.015em] text-ink">
          ControlClaw
        </span>
      </Link>

      <div className="w-full max-w-[460px] rounded-[14px] border border-line bg-surface p-6 text-center shadow-sm">
        {icon ? (
          <div className="mb-3 text-[40px] leading-none font-semibold tracking-[-0.03em] text-ink-2">
            {icon}
          </div>
        ) : null}
        <h1 className="text-[18px] font-semibold tracking-[-0.015em] text-ink">{title}</h1>
        <p className="mt-2 text-pretty text-[13.5px] text-ink-2">{message}</p>

        <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-center">
          {showSecondaryAction && secondaryAction ? (
            <Button variant="outline" onClick={secondaryAction.onClick}>
              {secondaryAction.label}
            </Button>
          ) : null}
          <Button variant="brand" onClick={primaryAction.onClick}>
            {primaryAction.label}
          </Button>
        </div>
      </div>

      <p className="mt-6 text-[13px] text-ink-2">
        Need help?{" "}
        <Link href="/" className="font-medium text-brand hover:underline">
          Contact support
        </Link>
        .
      </p>
    </div>
  );
}
