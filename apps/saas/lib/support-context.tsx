"use client";

import { createContext, useContext } from "react";

/**
 * The support address for client components. It is decided on the server (`lib/support-address.ts`,
 * which reads `SUPPORT_EMAIL`) and handed down by the console's layout, so the browser never reads the
 * variable and both sides print the same address. Outside the provider it is null: the "Write to"
 * sentence is left out.
 */
const SupportAddressContext = createContext<string | null>(null);

export function SupportAddressProvider({ address, children }: { address: string | null; children: React.ReactNode }) {
  return <SupportAddressContext.Provider value={address}>{children}</SupportAddressContext.Provider>;
}

export function useSupportAddress(): string | null {
  return useContext(SupportAddressContext);
}
