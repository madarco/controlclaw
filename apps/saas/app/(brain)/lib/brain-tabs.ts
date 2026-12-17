import type { TabAnchors } from "@/app/(dashboard)/lib/console-tabs";

/** The Brain page's tabs (docs/plans/console-v3.md, unit 5). */
export const BRAIN_TABS = ["overview", "agents", "settings"] as const;

/** Section ids that other pages, emails and docs link to, and the tab that now holds them. */
export const BRAIN_TAB_ANCHORS: TabAnchors = {
  disk: "settings",
  backups: "settings",
  "brain-agents": "agents",
};
