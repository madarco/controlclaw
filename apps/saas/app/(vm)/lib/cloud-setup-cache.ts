/**
 * What `cloud-setup.server.ts` has read or made, kept in memory so the synchronous readers in
 * `hetzner.ts` (`getFirewallId`, `operatorSshKeys`) can use it. A leaf with no database import:
 * `hetzner.ts` is loaded by scripts that never touch the setup. On `globalThis`, so `next dev`'s
 * module reloads share one copy. Filled by `loadCloudSetup()` at start-up (instrumentation.ts) and
 * by every ensure call.
 */
export type CloudSetupCache = {
  installId?: string;
  noAccessKeyName?: string | null;
  noAccessKeyId?: number | null;
  defaultFirewallId?: number | null;
  /** Checked against Hetzner in this process (cloud-setup.server.ts), so not asked again. */
  keyChecked?: boolean;
  firewallChecked?: boolean;
};

const holder = globalThis as typeof globalThis & { __controlclawCloudSetup?: CloudSetupCache };

export function setupCache(): CloudSetupCache {
  return (holder.__controlclawCloudSetup ??= {});
}

/** Tests only. */
export function resetSetupCache(): void {
  holder.__controlclawCloudSetup = {};
}
