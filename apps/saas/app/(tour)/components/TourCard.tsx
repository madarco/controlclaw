"use client";

import { ArrowRight, ExternalLink } from "lucide-react";
import Link from "next/link";
import { Button } from "@/components/ui/button";

export interface TourCardProps {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  body: string;
  /** Optional secondary link, opened in a new tab so the tour is not lost. */
  cta?: { label: string; href: string };
  /** Zero-based position, for the dots. */
  index: number;
  total: number;
  /** The quiet button: "Skip tour" on the first run, "Close" on a page's help. */
  closeLabel: string;
  onClose: () => void;
  nextLabel: string;
  onNext: () => void;
  /** Shows a Back button from the second step on. */
  onBack?: () => void;
}

/** What goes inside the spotlight's card: the first-run tour and the "?" page help share it. */
export function TourCard({ icon: Icon, title, body, cta, index, total, closeLabel, onClose, nextLabel, onNext, onBack }: TourCardProps) {
  return (
    <>
      <div className="flex items-start gap-3">
        <div className="grid h-8 w-8 shrink-0 place-items-center rounded-[9px] bg-brand-soft text-brand-soft-fg">
          <Icon className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">{title}</h3>
          <p className="mt-1.5 text-[13px] leading-[1.55] text-ink-2">{body}</p>
          {cta ? (
            <Link
              href={cta.href}
              target="_blank"
              className="mt-2.5 inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-brand hover:text-brand-ink"
              data-testid="tour-cta"
            >
              {cta.label}
              <ExternalLink className="h-3.5 w-3.5" />
            </Link>
          ) : null}
        </div>
      </div>

      <div className="mt-[18px] flex items-center gap-3">
        {total > 1 ? (
          <div className="flex items-center gap-1.5" aria-hidden>
            {Array.from({ length: total }, (_, i) => (
              <span key={i} className={`h-[5px] rounded-full transition-all ${i === index ? "w-[18px] bg-brand" : "w-[5px] bg-line"}`} />
            ))}
          </div>
        ) : null}
        <span className="sr-only">
          Step {index + 1} of {total}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <Button variant="ghost" size="sm" className="h-[30px] rounded-[7px] text-[12.5px]" onClick={onClose} data-testid="tour-skip">
            {closeLabel}
          </Button>
          {onBack && index > 0 ? (
            <Button variant="outline" size="sm" className="h-[30px] rounded-[7px] text-[12.5px]" onClick={onBack} data-testid="tour-back">
              Back
            </Button>
          ) : null}
          <Button variant="brand" size="sm" className="h-[30px] gap-1.5 rounded-[7px] text-[12.5px]" onClick={onNext} data-testid="tour-next">
            {nextLabel}
            <ArrowRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
    </>
  );
}
