"use client";

import { HardDrive, Loader2, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, RecapRow, StatusLine } from "@/app/(dashboard)/components/console-ui";
import { diskSealReasonText, type DiskSealBox, type DiskSealsView } from "../lib/disk-seals";

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** Which key a box that is behind is sealed to, in words the owner can match to a key they hold. */
function sealedToText(box: DiskSealBox): string {
  if (box.key) return `Sealed to the key you replaced on ${day(box.key.replacedAt)}${box.key.fingerprint ? ` (${box.key.fingerprint})` : ""}.`;
  if (box.sealedTo) return `Sealed to an earlier key (${box.sealedTo}).`;
  return "Sealed to the key it was made with.";
}

const boxName = (box: DiskSealBox) => (box.role === "firewall" ? "Your firewall" : box.name);

/**
 * Under the recovery key on the Backups page: how many boxes' disks are sealed to this key, and
 * each box still on an earlier one with the reason (docs/plans/recovery-key-reseal.md).
 *
 * The count is read off the boxes' own sealed blobs; the reasons are the firewall's. Nothing here
 * starts a re-seal: the firewall does that when a replacement is confirmed with a code. The one
 * action is for a key that was saved without a code, which moves no disk until it is confirmed.
 */
export function DiskSealsCard({ seals, canAct, busy, onConfirm }: { seals: DiskSealsView; canAct: boolean; busy: boolean; onConfirm: () => void }) {
  const all = seals.behind.length === 0;
  return (
    <>
      <Card data-testid="org-backups-disk-seals">
        <RecapRow
          icon={HardDrive}
          title={
            <span data-testid="org-backups-disk-seals-count">
              Disks on this key: {seals.current} of {seals.total}
            </span>
          }
          desc={
            all
              ? "This key opens every box when no other box can."
              : "A box listed below opens with the earlier key, not this one. Keep that key until this list is empty."
          }
        />
        {seals.behind.map((box) => (
          <RecapRow
            key={box.vmId}
            data-testid={`org-backups-disk-seal-${box.vmId}`}
            icon={HardDrive}
            tone="warn"
            title={boxName(box)}
            desc={
              <>
                {sealedToText(box)} {diskSealReasonText(box)}
              </>
            }
          />
        ))}
      </Card>
      {seals.notMoved ? (
        <StatusLine
          tone="warn"
          data-testid="org-backups-disks-not-moved"
          right={
            <Button size="sm" variant="outline" disabled={!canAct || busy} onClick={onConfirm} data-testid="org-backups-confirm-key">
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
              Confirm
            </Button>
          }
        >
          Disks weren’t moved to this key. It was saved without a confirmation code, because nobody was approved on a channel. Confirm it with a
          code and your firewall seals every box to it.
        </StatusLine>
      ) : null}
    </>
  );
}
