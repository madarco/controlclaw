"use client";

import { Briefcase, Building2, Calendar, FileText, Lightbulb, Mail, Handshake, Users } from "lucide-react";
import { formatRelative } from "@controlclaw/console-ui/kit/RelativeTime";
import { cn } from "@/lib/utils";
import { initials, kindColour, kindOne } from "../../lib/brain-kinds";

/** A page's place inside these pages: `#slug=` on Pages, from any view. */
export const pageHref = (slug: string) => `/__cc/brain#slug=${encodeURIComponent(slug)}`;
/** One person on Lately's People tab. */
export const personHref = (slug: string) => `/__cc/brain/lately#person=${encodeURIComponent(slug)}`;

/** "18m ago", "3d ago"; nothing for a time that does not read. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "" : formatRelative(new Date(t), now);
}

const ICONS: Record<string, typeof Users> = {
  person: Users,
  company: Building2,
  meeting: Calendar,
  "calendar-event": Calendar,
  event: Calendar,
  project: Briefcase,
  concept: Lightbulb,
  email: Mail,
  deal: Handshake,
};

/** The `--c` custom property every kind-coloured bit reads. */
export const kindStyle = (kind: string | null | undefined) => ({ "--c": kindColour(kind) }) as React.CSSProperties;

/**
 * A page's badge: a person's initials, any other kind's icon, on its kind's colour. The colour is
 * mixed into the surface (background) and the ink (text), so it reads in both themes.
 */
export function KindAvatar({ kind, title, size = 32, className }: { kind: string | null | undefined; title: string; size?: number; className?: string }) {
  const Icon = ICONS[kind ?? ""] ?? FileText;
  const text = kind === "person" ? initials(title) : "";
  return (
    <span
      aria-hidden="true"
      style={{ ...kindStyle(kind), width: size, height: size, borderRadius: Math.round(size * 0.3), fontSize: Math.round(size * 0.36) }}
      className={cn(
        "grid shrink-0 place-items-center font-semibold tracking-[0.01em]",
        "bg-[color-mix(in_oklch,var(--c)_16%,var(--surface))] text-[color-mix(in_oklch,var(--c)_60%,var(--ink))]",
        "shadow-[inset_0_0_0_1px_color-mix(in_oklch,var(--c)_28%,transparent)]",
        className,
      )}
    >
      {text || <Icon style={{ width: Math.round(size * 0.46), height: Math.round(size * 0.46) }} />}
    </span>
  );
}

/** "● Person": a page's kind as a small pill. */
export function KindTag({ kind, className }: { kind: string | null | undefined; className?: string }) {
  return (
    <span
      style={kindStyle(kind)}
      className={cn(
        "inline-flex h-[22px] shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] font-semibold",
        "bg-[color-mix(in_oklch,var(--c)_13%,var(--surface))] text-[color-mix(in_oklch,var(--c)_55%,var(--ink))]",
        className,
      )}
    >
      <i aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[var(--c)]" />
      {kindOne(kind)}
    </span>
  );
}

/**
 * A link to another page as a row: badge, title, chevron (Linked from, Links to, Mentioned on).
 * `disabled` shows the same row with no link, for while an edit is not saved (following it would
 * drop the edit).
 */
export function PageLinkRow({
  slug,
  title,
  kind,
  href,
  className,
  disabled = false,
}: {
  slug: string;
  title: string | null;
  kind: string | null;
  href?: string;
  className?: string;
  disabled?: boolean;
}) {
  const inner = (
    <>
      <KindAvatar kind={kind} title={title || slug} size={24} />
      <span className="min-w-0 flex-1 truncate">{title || slug}</span>
      <span aria-hidden="true" className="text-ink-2">
        ›
      </span>
    </>
  );
  const row = "flex min-w-0 items-center gap-2.5 px-3.5 py-2 text-[13px]";
  if (disabled) {
    return (
      <span aria-disabled="true" className={cn(row, "cursor-not-allowed text-ink-2 opacity-60", className)}>
        {inner}
      </span>
    );
  }
  return (
    <a href={href ?? pageHref(slug)} className={cn(row, "text-ink hover:bg-bg focus-visible:bg-bg", className)}>
      {inner}
    </a>
  );
}
