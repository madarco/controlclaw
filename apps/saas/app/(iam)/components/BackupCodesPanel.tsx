"use client";

import { useState } from "react";
import { Check, Copy, Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";

/**
 * The one and only time a set of backup codes is readable.
 *
 * They are shown once because they are stored hashed, the same as a password — after this render
 * nobody, including us, can print them again. That is the whole reason for the "I have saved
 * these" gate: it is not ceremony, it is the last moment the codes exist in a readable form, and
 * closing the panel without them means the only way back into a locked-out account is an operator
 * reset.
 */
export function BackupCodesPanel({
  codes,
  onDone,
  doneLabel = "I have saved these codes",
  className,
}: {
  codes: string[];
  onDone?: () => void;
  doneLabel?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const [confirmed, setConfirmed] = useState(false);

  const asText = codes.join("\n");

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(asText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // A browser that refuses clipboard access still leaves the codes on screen to copy by hand.
      setCopied(false);
    }
  };

  const download = () => {
    const blob = new Blob([`${asText}\n`], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "controlclaw-backup-codes.txt";
    link.click();
    // Not in this tick: Firefox and Safari cancel the download if the blob URL is revoked before
    // they have started reading it, and the user gets no file and no error to explain why.
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  return (
    <div className={cn("space-y-4", className)} data-testid="backup-codes">
      <ul className="grid grid-cols-1 gap-x-6 gap-y-1 rounded-[10px] border border-line bg-bg p-4 font-mono text-[13px] text-ink sm:grid-cols-2">
        {codes.map((code) => (
          <li key={code} className="tabular-nums tracking-[0.02em]">
            {code}
          </li>
        ))}
      </ul>

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" onClick={copy} data-testid="backup-codes-copy">
          {copied ? <Check className="mr-1.5 h-3.5 w-3.5" /> : <Copy className="mr-1.5 h-3.5 w-3.5" />}
          {copied ? "Copied" : "Copy"}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={download} data-testid="backup-codes-download">
          <Download className="mr-1.5 h-3.5 w-3.5" />
          Download
        </Button>
      </div>

      {onDone ? (
        <div className="space-y-3">
          <label className="flex items-start gap-2.5 text-[13.5px] text-ink-2">
            <Checkbox
              checked={confirmed}
              onCheckedChange={(value) => setConfirmed(value === true)}
              data-testid="backup-codes-confirm"
              className="mt-0.5"
            />
            <span>
              I have saved these codes somewhere I can reach without my phone. They won’t be shown again.
            </span>
          </label>
          <Button type="button" disabled={!confirmed} onClick={onDone} data-testid="backup-codes-done">
            {doneLabel}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
