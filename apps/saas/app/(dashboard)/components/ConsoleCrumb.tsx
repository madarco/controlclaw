"use client";

import { createContext, useContext, useEffect, useState } from "react";

/**
 * The header breadcrumb's third level: the thing a page is about, under its nav item
 * ("Console › Agents › marcobot15"). The header knows the nav item from the path; only the page
 * knows the name, so the page (or a layout above it) renders `<ConsoleCrumb>` and the header
 * reads it from here.
 */

export type Crumb = { label: string; href?: string };

const CrumbContext = createContext<{ crumb: Crumb | null; setCrumb: (c: Crumb | null) => void }>({
  crumb: null,
  setCrumb: () => {},
});

export function ConsoleCrumbProvider({ children }: { children: React.ReactNode }) {
  const [crumb, setCrumb] = useState<Crumb | null>(null);
  return <CrumbContext.Provider value={{ crumb, setCrumb }}>{children}</CrumbContext.Provider>;
}

export function useConsoleCrumb(): Crumb | null {
  return useContext(CrumbContext).crumb;
}

/** Sets the breadcrumb's last level while it is mounted. Renders nothing. */
export function ConsoleCrumb({ label, href }: Crumb) {
  const { setCrumb } = useContext(CrumbContext);
  useEffect(() => {
    setCrumb({ label, href });
    return () => setCrumb(null);
  }, [label, href, setCrumb]);
  return null;
}
