"use client";

import { CircleHelp } from "lucide-react";
import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { MemberRole } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import { pageHelpFor, stepsForRole, type PageHelp } from "../lib/page-help-steps";
import { TourCard } from "./TourCard";
import { TourSpotlight } from "./TourSpotlight";
import { useSelfHosted } from "@/lib/self-hosted-context";

type PageHelpContextValue = {
  /** The page's help as this role sees it, or `null` on a page without any. */
  help: { icon: PageHelp["icon"]; steps: ReturnType<typeof stepsForRole> } | null;
  open: () => void;
  /** Set by `<PageHelpState>` on a page whose steps depend on what it shows (a feature off or on). */
  setState: (state: string | null) => void;
};

const PageHelpContext = createContext<PageHelpContextValue | null>(null);

/**
 * Holds the "?" help for whichever console page is open, and draws it when someone asks. Mounted
 * by the console shell, so it has the reader's role. Nothing is stored: the help opens only from
 * its button and closes when the page changes.
 */
export function PageHelpProvider({
  memberRole,
  route,
  children,
}: {
  memberRole: MemberRole | null | undefined;
  /** Demo only: the pathname to read the help for, instead of the real one. */
  route?: string;
  children: React.ReactNode;
}) {
  const realPath = usePathname();
  const pathname = route ?? realPath ?? "";
  const [pageState, setPageState] = useState<string | null>(null);
  const selfHosted = useSelfHosted();
  const help = useMemo(() => {
    const page = pageHelpFor(pathname);
    if (!page) return null;
    const steps = stepsForRole(page, memberRole, pageState, { selfHosted });
    return steps.length > 0 ? { icon: page.icon, steps } : null;
  }, [pathname, memberRole, pageState, selfHosted]);

  // The open help remembers the path it was opened on, so moving to another page closes it.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const [step, setStep] = useState(0);
  const open = useCallback(() => {
    setStep(0);
    setOpenOn(pathname);
  }, [pathname]);
  const close = useCallback(() => setOpenOn(null), []);

  const value = useMemo(() => ({ help, open, setState: setPageState }), [help, open]);
  const showing = help && openOn === pathname ? help : null;
  // The page can change state while the help is open (the feature was just turned on): stay in range.
  const at = showing ? Math.min(step, showing.steps.length - 1) : 0;
  const current = showing?.steps[at];

  return (
    <PageHelpContext.Provider value={value}>
      {children}
      {showing && current ? (
        <TourSpotlight anchor={current.anchor} side={current.side} stepKey={current.id} onEscape={close} label={current.title}>
          <TourCard
            icon={showing.icon}
            title={current.title}
            body={current.body}
            index={at}
            total={showing.steps.length}
            closeLabel="Close"
            onClose={close}
            onBack={() => setStep((s) => Math.max(0, s - 1))}
            nextLabel={at + 1 < showing.steps.length ? "Next" : "Done"}
            onNext={() => (at + 1 < showing.steps.length ? setStep(at + 1) : close())}
          />
        </TourSpotlight>
      ) : null}
    </PageHelpContext.Provider>
  );
}

/**
 * The "?" in a page's header. Renders nothing outside the console (no provider) and on pages that
 * have no help for this role.
 */
export function PageHelpButton({ className }: { className?: string }) {
  const ctx = useContext(PageHelpContext);
  if (!ctx?.help) return null;
  return (
    <button
      type="button"
      onClick={ctx.open}
      aria-label="Help for this page"
      title="Help for this page"
      className={cn(
        "inline-grid h-[38px] w-[38px] shrink-0 place-items-center rounded-[10px] text-ink-2 hover:bg-bg-2 hover:text-ink outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
        className,
      )}
      data-testid="page-help"
      data-tour="page-help"
    >
      <CircleHelp className="h-[17px] w-[17px]" />
    </button>
  );
}

/**
 * Tells the page help which state the page is in, for a page whose steps differ by state: the
 * Brain and Team chat pages show other steps before the feature is set up. Renders nothing.
 */
export function PageHelpState({ state }: { state: string }) {
  const setState = useContext(PageHelpContext)?.setState;
  useEffect(() => {
    if (!setState) return;
    setState(state);
    return () => setState(null);
  }, [setState, state]);
  return null;
}
