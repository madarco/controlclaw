"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { driveFolderNameSchema, extractFolderId } from "../lib/drive.schema";
import type { DriveFolderView, DriveView } from "../lib/drive.schema";
import type { Busy } from "./useDriveChange";

export type DriveFolderSubmit = { folder: string; name: string; mode: "ro" | "rw"; vmIds: string[] };

/**
 * Add a folder, or change one that is already there.
 *
 * It asks for a pasted Drive link rather than offering a picker, and says why: Google's picker only
 * works with the `drive.file` scope, and that scope does not grant access to a picked folder's
 * contents — so a picker here would look helpful and hand over nothing.
 */
export function AddDriveFolderDialog({
  open,
  view,
  editing,
  state,
  onSubmit,
  onClose,
}: {
  open: boolean;
  view: DriveView;
  /** Set when changing a folder that already exists: the link is then fixed. */
  editing: DriveFolderView | null;
  state: Busy;
  onSubmit: (input: DriveFolderSubmit) => void;
  onClose: () => void;
}) {
  const [folder, setFolder] = useState("");
  const [name, setName] = useState("");
  const [mode, setMode] = useState<"ro" | "rw">("ro");
  const [vmIds, setVmIds] = useState<string[]>([]);

  useEffect(() => {
    if (!open) return;
    setFolder(editing ? editing.url : "");
    setName(editing?.name ?? "");
    setMode(editing?.mode ?? "ro");
    setVmIds(editing ? editing.mounts.map((m) => m.vmId) : []);
  }, [open, editing]);

  const folderId = extractFolderId(folder);
  const nameCheck = driveFolderNameSchema.safeParse(name);
  const nameError = name.length > 0 && !nameCheck.success ? nameCheck.error.issues[0].message : null;
  const canWrite = view.account?.canWrite ?? false;
  const borrowed = view.account?.kind === "google_account";
  const ready = !!folderId && nameCheck.success && !(mode === "rw" && !canWrite);

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[560px]" data-testid="drive-folder-dialog">
        <DialogHeader>
          <DialogTitle>{editing ? `Change ${editing.name}` : "Add a Drive folder"}</DialogTitle>
          <DialogDescription>
            It appears on each agent you pick at <span className="font-mono text-[12.5px]">/home/controlclaw/drive/{name || "<name>"}</span>.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div>
            <Label htmlFor="drive-folder">Folder link</Label>
            <Input
              id="drive-folder"
              data-testid="drive-folder-input"
              className="mt-1"
              placeholder="https://drive.google.com/drive/folders/…"
              value={folder}
              onChange={(e) => setFolder(e.target.value)}
              disabled={!!editing}
              spellCheck={false}
            />
            {folder && !folderId ? (
              <p className="mt-1 text-[13px] text-block" data-testid="drive-folder-error">
                That isn’t a folder link. Use Copy link in the folder’s Share dialog, or copy Drive’s address bar.
              </p>
            ) : (
              <p className="mt-1 text-[13px] text-ink-2">
                {folderId ? (
                  <>
                    Folder <span className="font-mono">{folderId}</span>
                  </>
                ) : (
                  // Said here because "why is there no picker?" is the first thing anyone asks.
<>
                    {borrowed
                      ? "Open the folder in Google Drive as the account you connected. Use Copy link in its Share dialog, or copy Drive’s address bar. "
                      : `Share the folder with ${view.account?.accountLabel ?? "the service account"} in Drive first. Then use Copy link in its Share dialog, or copy Drive’s address bar. `}
                    Google&apos;s file picker cannot be used: its scope doesn’t grant access to a folder’s contents.
                  </>
                )}
              </p>
            )}
          </div>

          <div>
            <Label htmlFor="drive-name">Name on the agent</Label>
            <Input id="drive-name" data-testid="drive-name-input" className="mt-1" placeholder="Notes" value={name} onChange={(e) => setName(e.target.value)} />
            {nameError ? (
              <p className="mt-1 text-[13px] text-block" data-testid="drive-name-error">
                {nameError}
              </p>
            ) : null}
          </div>

          <div>
            <Label>Access</Label>
            <RadioGroup className="mt-1.5 space-y-2" value={mode} onValueChange={(v) => setMode(v as "ro" | "rw")}>
              <label className="flex items-start gap-2.5 text-[13.5px] text-ink">
                <RadioGroupItem value="ro" className="mt-0.5" data-testid="drive-mode-ro" />
                <span>
                  Read-only
                  <span className="block text-[13px] text-ink-2">The agent can read and search the folder. Nothing it does can change Drive.</span>
                </span>
              </label>
              <label className="flex items-start gap-2.5 text-[13.5px] text-ink">
                <RadioGroupItem value="rw" className="mt-0.5" disabled={!canWrite} data-testid="drive-mode-rw" />
                <span className={canWrite ? "" : "opacity-60"}>
                  Read and write
                  <span className="block text-[13px] text-ink-2">
                    {canWrite
                      ? borrowed
                        ? "The agent can add, change and delete files. ControlClaw checks this against Drive when you add the folder. Google refuses new files in a folder shared read-only, and in anything under Computers in Drive for desktop. A delete goes to your Drive bin, so it is recoverable there."
                        : "The agent can add, change and delete files. A delete goes to your Drive bin, so it is recoverable there."
                      : "Your Google connection is read-only. Reconnect it with “Let agents change files” ticked to use this."}
                  </span>
                </span>
              </label>
            </RadioGroup>
          </div>

          <div>
            <Label>Mount it on</Label>
            {view.agents.length === 0 ? (
              <p className="mt-1 text-[13px] text-ink-2">No agents yet. Add the folder now and give it to an agent when you have one.</p>
            ) : (
              <div className="mt-1.5 space-y-2">
                {view.agents.map((a) => (
                  <label key={a.vmId} className="flex items-center gap-2.5 text-[13.5px] text-ink">
                    <Checkbox
                      checked={vmIds.includes(a.vmId)}
                      onCheckedChange={(v) => setVmIds((prev) => (v === true ? [...prev, a.vmId] : prev.filter((id) => id !== a.vmId)))}
                      data-testid={`drive-agent-${a.vmId}`}
                      // Changing which agents mount a folder is one change per agent on the
                      // firewall, so the edit dialog does not offer it: the row's own toggles do.
                      disabled={!!editing}
                    />
                    {a.displayName || a.name}
                  </label>
                ))}
                {editing ? <p className="text-[13px] text-ink-2">Use the row’s agent toggles to mount or unmount this folder.</p> : null}
              </div>
            )}
          </div>

          <p className="rounded-xl border border-line bg-bg-2 px-4 py-3 text-[13px] text-ink-2">
            <strong className="font-semibold text-ink">Google Docs, Sheets and Slides do not appear in the folder.</strong> Drive keeps no
            file for them, and what it exports instead is empty in a mount. An agent would read a blank document without knowing. A folder of only Google files looks empty here. Use the Google Drive app connection to work with those.
          </p>

          {borrowed ? (
            <p className="rounded-xl border border-ask-border bg-ask-soft px-4 py-3 text-[13px] text-ask-fg" data-testid="drive-folder-reach">
              These mounts use your Google account, so what the agents can reach through your firewall is everything that account’s Drive
              access allows, not only this folder. Picking one folder here decides what appears on the agent, not what the token could fetch.
            </p>
          ) : null}
        </div>

        {state.error ? (
          <p className="text-[13px] text-block" data-testid="drive-folder-submit-error">
            {state.error}
          </p>
        ) : null}

        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={state.busy}>
            Cancel
          </Button>
          <Button data-testid="drive-folder-submit" disabled={state.busy || !ready} onClick={() => onSubmit({ folder, name: name.trim(), mode, vmIds })}>
            {state.busy ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
            {editing ? "Save changes" : "Add folder"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
