"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

/**
 * The tab strip over the Templates, Skills and Shared notes pages. The three share one sidebar
 * entry (Templates), and this is how a person moves between them. The tabs are links: each page
 * keeps its own URL. Same look as the tabs on an agent's page (`AnchorTabs`).
 */
const TABS = [
  { id: "templates", label: "Templates", href: "/dashboard/templates" },
  { id: "skills", label: "Skills", href: "/dashboard/skills" },
  { id: "notes", label: "Shared notes", href: "/dashboard/notes" },
] as const;

/** `canOpenTemplates` is false for a member: the Templates page is for owners and admins, so its tab is left out. */
export function TemplatesTabs({ canOpenTemplates, pathname: given }: { canOpenTemplates: boolean; pathname?: string }) {
  const current = usePathname() ?? "";
  const pathname = given ?? current;
  return (
    <nav aria-label="Templates, skills and shared notes" className="mx-auto max-w-[1180px] px-6 pt-[18px] md:px-9" data-testid="templates-tabs">
      <div className="flex gap-1 overflow-x-auto border-b border-line pb-2.5">
        {TABS.filter((tab) => canOpenTemplates || tab.id !== "templates").map((tab) => {
          const active = pathname === tab.href || pathname.startsWith(tab.href + "/");
          return (
            <Link
              key={tab.id}
              href={tab.href}
              aria-current={active ? "page" : undefined}
              data-testid={`templates-tab-${tab.id}`}
              className={cn("shrink-0 rounded-[7px] px-2.5 py-1.5 text-[13px] whitespace-nowrap", active ? "bg-bg font-semibold text-ink" : "text-ink-2 hover:bg-bg hover:text-ink")}
            >
              {tab.label}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
