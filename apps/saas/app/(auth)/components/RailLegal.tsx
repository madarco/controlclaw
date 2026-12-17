"use client";

import { useSelfHosted } from "@/lib/self-hosted-context";

/**
 * The rail's line about our terms. Not on a self-hosted console: they are ControlClaw's terms for
 * the cloud, and the owner's own console has none of ours (docs/features/self-hosted.md).
 */
export function RailLegal({ trust, children }: { trust?: boolean; children?: React.ReactNode }) {
  const selfHosted = useSelfHosted();
  if (selfHosted) return null;
  return (
    <p className="ob-rail-legal" style={trust ? undefined : { marginTop: 0 }}>
      {children ?? (
        <>
          By continuing you agree to our <a href="/terms">Terms</a> and <a href="/privacy">Privacy Policy</a>.
        </>
      )}
    </p>
  );
}
