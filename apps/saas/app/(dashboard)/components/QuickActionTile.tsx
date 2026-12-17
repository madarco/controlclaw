import Link from "next/link";
import { cn } from "@/lib/utils";

type Tone = "default" | "allow" | "ask" | "ink";

const TONE_CLASSES: Record<Tone, string> = {
  default: "bg-brand-soft text-brand-soft-fg",
  allow: "bg-allow-soft text-allow-fg",
  ask: "bg-ask-soft text-ask-fg",
  ink: "bg-bg-2 text-ink",
};

interface QuickActionTileProps {
  /** Omit to render a button instead of a link (e.g. when wrapped in a modal trigger). */
  href?: string;
  title: string;
  sub: string;
  icon: React.ComponentType<{ className?: string }>;
  tone?: Tone;
  onClick?: () => void;
}

const TILE_CLASSES =
  "flex w-full items-center gap-3 rounded-[11px] border border-line bg-surface p-[13px] text-left transition-[border-color,box-shadow] hover:border-line-2 hover:shadow-sm";

export function QuickActionTile({ href, title, sub, icon: Icon, tone = "default", onClick }: QuickActionTileProps) {
  const body = (
    <>
      <span className={cn("grid h-[38px] w-[38px] shrink-0 place-items-center rounded-[10px]", TONE_CLASSES[tone])}>
        <Icon className="h-[18px] w-[18px]" />
      </span>
      <span className="min-w-0">
        <span className="block text-[13.5px] font-semibold text-ink">{title}</span>
        <span className="block text-xs text-ink-2">{sub}</span>
      </span>
    </>
  );

  if (!href) {
    return (
      <button type="button" onClick={onClick} className={TILE_CLASSES}>
        {body}
      </button>
    );
  }

  return (
    <Link href={href} onClick={onClick} className={TILE_CLASSES}>
      {body}
    </Link>
  );
}
