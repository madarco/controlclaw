"use client";

// `global-error.tsx` replaces the root layout, so `app/layout.tsx` — and with it the only import
// of the stylesheet that defines every token below, and the rule binding `--font-sans` to Inter —
// is not in this entry's module graph. Without this import the page renders unstyled.
import "@/app/console.css";
import { inter } from "@/lib/fonts";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { ConsoleBrandMark } from "@/app/(dashboard)/components/ConsoleBrandMark";

/**
 * The screen for an error the root layout could not survive.
 *
 * `global-error.tsx` replaces the root layout, so this renders its own `<html>` and `<body>` and
 * cannot inherit the fonts the layout sets. It loads Inter itself and pins the variable the theme
 * reads, rather than falling back to whatever the browser picks — which is how this screen ended
 * up in a different typeface from the rest of the product (T-73).
 *
 * Kept deliberately plain: it renders when something has already gone badly wrong, so it uses no
 * data, no session and nothing that could throw a second time.
 */

interface GlobalErrorPageProps {
  title: string;
  message: string;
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

export default function GlobalErrorPage({
  title,
  message,
  icon,
  primaryAction,
  secondaryAction,
  showSecondaryAction = true,
}: GlobalErrorPageProps) {
  return (
    <html lang="en" className={inter.variable} suppressHydrationWarning>
      <head>
        {/*
          The root `ThemeProvider` is not here either, so nothing applies the `dark` class and a
          dark-theme reader would get the light palette. Follow the OS preference, inline, before
          first paint — there is no app to ask, and this page must not depend on one.
        */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "try{if(localStorage.theme==='dark'||(!localStorage.theme&&matchMedia('(prefers-color-scheme:dark)').matches))document.documentElement.classList.add('dark')}catch(e){}",
          }}
        />
      </head>
      <body className="antialiased">
        <div className="flex min-h-screen w-full flex-col items-center justify-center bg-bg px-4 py-16">
          <Link href="/" className="mb-8 inline-flex items-center gap-2.5">
            <ConsoleBrandMark size={26} />
            <span className="text-[19px] font-semibold tracking-[-0.015em] text-ink">ControlClaw</span>
          </Link>

          <div className="w-full max-w-[460px] rounded-[14px] border border-line bg-surface p-6 text-center shadow-sm">
            {icon ? (
              <div className="mb-3 text-[40px] leading-none font-semibold tracking-[-0.03em] text-ink-2">{icon}</div>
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
      </body>
    </html>
  );
}
