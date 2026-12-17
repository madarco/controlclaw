"use client";

import { createContext, useContext } from "react";
import { usePathname } from "next/navigation";

/**
 * The path the console's shell lights its nav item and names its breadcrumb from. It is the URL's,
 * except on a `/demo` page that shows a console page: there the demo names the page it stands for
 * (`ConsoleShot`'s `path`), so the sidebar and the header look as they do on the real page.
 */
const ConsolePathnameContext = createContext<string | null>(null);

export function ConsolePathnameProvider({ path, children }: { path: string | null; children: React.ReactNode }) {
  return <ConsolePathnameContext.Provider value={path}>{children}</ConsolePathnameContext.Provider>;
}

export function useConsolePathname(): string | null {
  const fromUrl = usePathname();
  return useContext(ConsolePathnameContext) ?? fromUrl;
}
