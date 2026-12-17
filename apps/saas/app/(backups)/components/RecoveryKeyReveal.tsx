"use client";

import { AlertTriangle, Download, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { downloadRecoveryKey, SAVED_PHRASE, type NewRecoveryKey } from "../lib/recovery-key";

/**
 * A new recovery key, shown once: the key, copy and download, the warning, and the "I saved it" box.
 *
 * Used by the Backups dialog and the console's create-agent dialog. Onboarding shows the same
 * thing in its own styles (`OnboardingRecoveryKeyStep`) with the same hook and helpers.
 */
export function RecoveryKeyReveal({
  recoveryKey,
  failed,
  typed,
  onTypedChange,
  replace = false,
  idPrefix = "rk",
}: {
  recoveryKey: NewRecoveryKey | null;
  failed: string | null;
  typed: string;
  onTypedChange: (v: string) => void;
  /** Replacing an existing key: old backups stay on the old one, so both have to be kept. */
  replace?: boolean;
  idPrefix?: string;
}) {
  if (failed) {
    return <div className="rounded-[10px] border border-block-border bg-block-soft px-3.5 py-2.5 text-[12.5px] text-block">{failed}</div>;
  }
  if (!recoveryKey) {
    return (
      <div className="flex items-center gap-2 py-6 text-[13px] text-ink-2">
        <Loader2 className="h-4 w-4 animate-spin" />
        Creating your key…
      </div>
    );
  }
  return (
    <div className="grid gap-3">
      <div className="grid gap-1.5">
        <Label htmlFor={`${idPrefix}-value`}>Recovery key</Label>
        <code
          id={`${idPrefix}-value`}
          className="block break-all rounded-[10px] border border-line bg-bg-2 px-3.5 py-3 font-mono text-[12.5px] leading-relaxed text-ink"
          data-testid="backup-recovery-key-value"
        >
          {recoveryKey.display}
        </code>
        <div className="flex flex-wrap items-center gap-2">
          <CopyButton value={recoveryKey.display} label="Copy the key" />
          <Button size="sm" variant="outline" onClick={() => downloadRecoveryKey(recoveryKey)} data-testid="backup-recovery-key-download">
            <Download className="h-3.5 w-3.5" />
            Download
          </Button>
          <span className="text-[12px] text-ink-2">Fingerprint {recoveryKey.fingerprint}</span>
        </div>
      </div>

      <div className="flex gap-2 rounded-[10px] border border-block-border bg-block-soft px-3.5 py-3 text-[12.5px] text-block" data-testid="backup-recovery-key-warning">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <div className="grid gap-1">
          <strong className="font-semibold">This is shown once. ControlClaw cannot recover it for you.</strong>
          <span>Lose it, and backups from before a rebuild are gone for good.</span>
          {replace ? <span>Earlier backups keep the old key: keep both until they age out.</span> : null}
        </div>
      </div>

      <div className="grid gap-1.5">
        <Label htmlFor={`${idPrefix}-typed`}>
          Type <strong className="text-ink">{SAVED_PHRASE}</strong> to continue
        </Label>
        <Input
          id={`${idPrefix}-typed`}
          value={typed}
          onChange={(e) => onTypedChange(e.target.value)}
          placeholder={SAVED_PHRASE}
          autoComplete="off"
          data-testid="backup-recovery-key-typed"
        />
      </div>
    </div>
  );
}
