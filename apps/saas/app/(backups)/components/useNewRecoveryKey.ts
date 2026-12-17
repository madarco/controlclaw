"use client";

import { useEffect, useState } from "react";
import { createRecoveryKey, type NewRecoveryKey } from "../lib/recovery-key";

/**
 * A fresh recovery key, made in this page while `active` is true and dropped as soon as it is not.
 *
 * Shared by every place a key is made — the Backups dialog, onboarding, and the create-agent
 * dialog — so they all make the same key the same way. The secret lives in React state only: never
 * in storage, never in a request.
 */
export function useNewRecoveryKey(active: boolean): { recoveryKey: NewRecoveryKey | null; failed: string | null } {
  const [recoveryKey, setRecoveryKey] = useState<NewRecoveryKey | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    if (!active) {
      // Drop the secret as soon as it is no longer on screen rather than waiting for unmount.
      setRecoveryKey(null);
      setFailed(null);
      return;
    }
    let cancelled = false;
    void createRecoveryKey().then(
      (k) => !cancelled && setRecoveryKey(k),
      (e: Error) => !cancelled && setFailed(e.message || "Your browser couldn’t make a key."),
    );
    return () => {
      cancelled = true;
    };
  }, [active]);

  return { recoveryKey, failed };
}
