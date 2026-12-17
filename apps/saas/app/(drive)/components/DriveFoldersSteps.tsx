"use client";

import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ServiceAccountAddress } from "./ServiceAccountAddress";

function Step({ n, title, children }: { n: number; title: React.ReactNode; children?: React.ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-brand-soft text-[12px] font-semibold text-brand-ink" aria-hidden>
        {n}
      </span>
      <div className="min-w-0 flex-1 space-y-2 pt-0.5">
        <div className="text-[13.5px] font-medium text-ink">{title}</div>
        {children}
      </div>
    </li>
  );
}

/**
 * What the folder list shows when a credential is connected and nothing is mounted yet: the three
 * things to do next, in order. The Add folder button here runs the same handler as the one in the
 * header.
 *
 * Step 1 differs by source. A service account has to be given the folder, so its address is here
 * with a Copy button. A borrowed Google account already owns its Drive, so there is nothing to share
 * and nothing to copy — telling somebody to share a folder with their own address would be a dead
 * end they would follow for a while before doubting it.
 */
export function DriveFoldersSteps({
  borrowed,
  email,
  canManage,
  onAdd,
  addDisabled,
}: {
  /** True for a borrowed Google account, false for a service account key. */
  borrowed: boolean;
  /** The service account's `client_email`, or the borrowed account's address; null before the firewall has read the credential. */
  email: string | null;
  canManage: boolean;
  onAdd: () => void;
  addDisabled: boolean;
}) {
  if (!canManage) {
    return (
      <p className="rounded-xl border border-line bg-surface px-4 py-6 text-center text-[13.5px] text-ink-2" data-testid="drive-no-folders">
        No folders yet. An owner or admin adds them here.
      </p>
    );
  }

  return (
    <div className="rounded-xl border border-line bg-surface p-4" data-testid="drive-no-folders">
      <div className="text-sm font-semibold text-ink">No folders yet</div>
      <ol className="mt-3 space-y-4" data-testid="drive-no-folders-steps">
        {borrowed ? (
          <Step n={1} title="Open a folder in Google Drive">
            <p className="text-[13px] text-ink-2">
              Sign in as {email ? <span className="font-mono text-[12.5px] text-ink">{email}</span> : "the account you connected"} and open the
              folder you want the agents to have. Anything in that account’s own Drive can be mounted read-write. A folder somebody shared
              with it read-only, or one under <b className="font-medium text-ink">Computers</b>, can only be read.
            </p>
          </Step>
        ) : (
          <Step n={1} title={email ? "Share a folder with this address" : "Share a folder with the service account’s address"}>
            {email ? <ServiceAccountAddress email={email} data-testid="drive-steps-address" /> : null}
            <p className="text-[13px] text-ink-2">
              Open the folder in Google Drive, click <b className="font-medium text-ink">Share</b>, paste the address and pick{" "}
              <b className="font-medium text-ink">Viewer</b>. Pick Editor only if the folder is on a shared drive and you want the agent to write
              to it. Google will warn that the address isn’t a Gmail account; that is expected.
            </p>
          </Step>
        )}
        <Step n={2} title="Copy the folder’s link">
          <p className="text-[13px] text-ink-2">
            {borrowed ? (
              <>
                Click <b className="font-medium text-ink">Share</b> then <b className="font-medium text-ink">Copy link</b>. The address in
                Drive’s address bar works too.
              </>
            ) : (
              <>
                In the same Share dialog, click <b className="font-medium text-ink">Copy link</b>. The address in Drive’s address bar works
                too.
              </>
            )}
          </p>
        </Step>
        <Step n={3} title="Click Add folder and paste that link">
          <Button size="sm" disabled={addDisabled} onClick={onAdd} data-testid="drive-steps-add-folder">
            <Plus className="mr-1.5 h-3.5 w-3.5" />
            Add folder
          </Button>
        </Step>
      </ol>
    </div>
  );
}
