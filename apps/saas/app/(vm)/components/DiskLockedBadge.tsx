import Link from "next/link";
import { Lock } from "lucide-react";
import { cn } from "@/lib/utils";
import { lostBadgeTitle } from "../lib/disk-pairing";

/**
 * "Disk locked", as a pill that links to the box's Encrypted disk section, where the recovery-key
 * form is. Same size and tone as the Update pill it sits next to on the cards. Whether to draw it is
 * `diskLockedBadge`, and the link is `diskSectionHref` (`../lib/disk-badge.ts`).
 */
export function DiskLockedBadge({ href, className, testId = "disk-locked-badge" }: { href: string; className?: string; testId?: string }) {
  return (
    <Link
      href={href}
      className={cn(
        "inline-flex h-[20px] w-fit shrink-0 items-center gap-1 rounded-full border border-ask-border bg-ask-soft px-2 text-[11px] font-semibold text-ask-fg hover:bg-ask-soft/80",
        className,
      )}
      data-testid={testId}
      title="This box’s encrypted disk is locked. See its Encrypted disk section for what opens it."
    >
      <Lock className="h-[11px] w-[11px]" />
      Disk locked
    </Link>
  );
}

const NOTE = {
  pairing: ["Pairing its disk", "This new agent is sending its disk key to your firewall, which takes a few minutes. Until then, a restart of its server would leave the disk locked. Hard reboot, Power off and Change size ask you first. Stop and Restart only act on the agent’s software and aren’t affected."],
  lost: ["Disk not paired", null],
  silent: ["Disk may be locked", "This agent has said nothing about its disk since it was created. Its disk may be locked. Open its Encrypted disk section to see what can be done."],
} as const;

/**
 * What a running agent's card says when its disk is not known to be paired (`../lib/disk-pairing.ts`,
 * `diskCardNote`), where "Disk locked" would be. Links to the same section, which says more.
 * The "not paired" title is one of two, by whether a recovery key could open the disk.
 */
export function DiskNoteBadge({ note, href, className, testId, recoverable }: { note: keyof typeof NOTE; href: string; className?: string; testId?: string; /** Whether a recovery key could open the disk afterwards. */ recoverable?: boolean | null }) {
  return (
    <Link
      href={href}
      className={cn(
        "inline-flex h-[20px] w-fit shrink-0 items-center gap-1 rounded-full border px-2 text-[11px] font-semibold",
        note === "pairing" ? "border-line bg-surface text-ink-2 hover:bg-ask-soft/60" : "border-ask-border bg-ask-soft text-ask-fg hover:bg-ask-soft/80",
        className,
      )}
      data-testid={testId ?? `disk-note-badge-${note}`}
      title={NOTE[note][1] ?? lostBadgeTitle(recoverable)}
    >
      <Lock className="h-[11px] w-[11px]" />
      {NOTE[note][0]}
    </Link>
  );
}
