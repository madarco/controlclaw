"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ExternalLink, FolderOpen, HardDrive, Loader2, Pencil, Plus, RotateCw, ShieldAlert, Trash2 } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { driveGoogleUsable, type DriveFolderView, type DriveMountView, type DriveView } from "../lib/drive.schema";
import { AddDriveFolderDialog, type DriveFolderSubmit } from "./AddDriveFolderDialog";
import { ConnectDriveDialog, type ConnectDriveSubmit } from "./ConnectDriveDialog";
import { DriveFoldersIntro } from "./DriveFoldersIntro";
import { DriveFoldersSteps } from "./DriveFoldersSteps";
import { ServiceAccountAddress } from "./ServiceAccountAddress";
import { IDLE, useDriveChange } from "./useDriveChange";

/** Poll cadence: fast while a change is in flight, relaxed otherwise. */
const POLL_ACTIVE_MS = 3_000;
const POLL_IDLE_MS = 20_000;

type Dialog =
  | { kind: "connect" }
  | { kind: "folder"; editing: DriveFolderView | null }
  | { kind: "remove"; folder: DriveFolderView }
  | { kind: "forget" }
  | null;

function bytes(n: number | null): string {
  if (n === null) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** One agent's line under a folder. The order is: is it there, is it busy, is it wrong. */
function mountLine(m: DriveMountView, connected: boolean, borrowed: boolean): { text: string; tone: "allow" | "ask" | "block" | "muted" } {
  // Named by source, because the fix is in a different place for each: a key to replace here, or a
  // Google account to reconnect on another page.
  if (!connected) return { text: borrowed ? "waiting for a working Google account" : "waiting for a working service account key", tone: "ask" };
  if (m.reportedAt === null) return { text: "not reported yet", tone: "muted" };
  if (m.outOfSpace) return { text: "the box is out of disk for the cache", tone: "block" };
  if (m.lastError) return { text: m.lastError, tone: "block" };
  if (!m.mounted) return { text: m.active === "activating" ? "starting" : "not mounted", tone: m.active === "activating" ? "ask" : "block" };
  const parts = [`cache ${bytes(m.cacheBytes)}`];
  // A queue Drive keeps refusing is not a busy queue. rclone retries for ever without marking
  // anything errored, so saying only "N to upload" reads as progress when nothing is moving.
  if (m.failingUploads) parts.push(`${m.failingUploads} cannot be saved to Drive`);
  else if (m.queuedUploads) parts.push(`${m.queuedUploads} to upload`);
  if (m.erroredFiles) parts.push(`${m.erroredFiles} failed`);
  return { text: `mounted · ${parts.join(" · ")}`, tone: m.failingUploads || m.erroredFiles ? "block" : "allow" };
}

const TONE = {
  allow: "text-allow",
  ask: "text-ask",
  block: "text-block",
  muted: "text-ink-2",
} as const;

export interface DriveFoldersPanelProps {
  initial: DriveView;
  /** Demo pages pass false so the panel never calls the RPC. */
  live?: boolean;
  /** Off on the Drive folders page, whose own page heading already says what this is. */
  heading?: boolean;
}

export function DriveFoldersPanel({ initial, live = true, heading = true }: DriveFoldersPanelProps) {
  const [view, setView] = useState<DriveView>(initial);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [rowBusy, setRowBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!live) return;
    try {
      setView(await orpc.drive.get());
    } catch (error) {
      console.error("drive.get failed", error);
    }
  }, [live]);

  const change = useDriveChange({ live, initial: initial.openChange, onSettled: () => refresh() });
  const { tracking, state, setState } = change;

  // Read through a ref, not a dependency. `useFirewallChange` replaces `tracking` with a fresh
  // object every couple of seconds while a change is in flight, so depending on the object itself
  // tore this effect down and rescheduled it before its own 3s timer ever fired — the list froze
  // during exactly the period the faster cadence exists for.
  const trackingRef = useRef(tracking);
  trackingRef.current = tracking;

  useEffect(() => {
    if (!live) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const next = () => (trackingRef.current ? POLL_ACTIVE_MS : POLL_IDLE_MS);
    const loop = async () => {
      if (stopped) return;
      await refresh();
      if (!stopped) timer = setTimeout(loop, next());
    };
    timer = setTimeout(loop, next());
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [live, refresh]);

  // A change started elsewhere (another tab, somebody else) shows up here too.
  const lastOpenId = useRef<string | null>(initial.openChange?.id ?? null);
  useEffect(() => {
    if (view.openChange && view.openChange.id !== lastOpenId.current) {
      lastOpenId.current = view.openChange.id;
      change.setTracking(view.openChange);
    }
    if (!view.openChange) lastOpenId.current = null;
  }, [view.openChange]); // eslint-disable-line react-hooks/exhaustive-deps

  // The code dialog takes over from whichever dialog started the change.
  useEffect(() => {
    if (tracking?.status === "awaiting_code") setDialog(null);
  }, [tracking?.status]);

  /** The change is the code dialog's from here on; nothing else may be open over it. */
  const codeChange = tracking?.status === "awaiting_code" ? tracking : null;

  // A change that went through closes the dialog it came from. One that FAILED does not: the reason
  // is rendered inside that dialog, and closing it would take the reason with it.
  const wasTracking = useRef(false);
  useEffect(() => {
    if (wasTracking.current && !tracking && !state.error) setDialog(null);
    wasTracking.current = !!tracking;
  }, [tracking, state.error]);

  const account = view.account;
  const canManage = view.canManage;
  // One handler for both Add folder buttons: the header's and the one in the empty list's steps.
  const addFolderDisabled = !!tracking || view.folders.length >= view.maxFolders;
  const openAddFolder = () => setDialog({ kind: "folder", editing: null });
  const borrowed = account?.kind === "google_account";
  const googleOk = driveGoogleUsable(view.google);
  // Derived by `runGetDrive` from the EFFECTIVE scope, so it follows a Google account reconnected
  // with less without anything being written to the Drive rows.
  const canWrite = account?.canWrite ?? false;

  return (
    <section className="space-y-4" data-testid="drive-panel">
      {/* On its own page the heading is the page's, and the panel leads with where things stand. */}
      {!heading ? <DriveFoldersIntro drive={view} /> : null}
      <header className={cn("flex flex-wrap items-start gap-3", heading ? "justify-between" : "justify-end", !heading && !live && !(canManage && account) && "hidden")}>
        {heading ? (
          <div>
            <h2 className="flex items-center gap-2 text-[15px] font-semibold text-ink">
              <HardDrive className="h-4 w-4" />
              Google Drive folders
            </h2>
            <p className="mt-0.5 max-w-2xl text-[13.5px] text-ink-2">
              Pick folders in your Drive and they appear on your agents as ordinary directories. You open the same files in Drive, in
              Google Docs, or on your own machine.
            </p>
          </div>
        ) : null}
        <div className="flex items-center gap-2">
          {live ? (
            <Button
              variant="ghost"
              size="sm"
              data-testid="drive-refresh"
              onClick={async () => {
                setRowBusy("refresh");
                try {
                  await orpc.drive.refreshMounts();
                } catch (error) {
                  console.error("drive.refreshMounts failed", error);
                }
                await refresh();
                setRowBusy(null);
              }}
              disabled={rowBusy === "refresh"}
            >
              <RotateCw className={cn("mr-1.5 h-3.5 w-3.5", rowBusy === "refresh" && "animate-spin")} />
              Refresh
            </Button>
          ) : null}
          {canManage && account ? (
            <Button size="sm" data-testid="drive-add-folder" disabled={addFolderDisabled} onClick={openAddFolder}>
              <Plus className="mr-1.5 h-3.5 w-3.5" />
              Add folder
            </Button>
          ) : null}
        </div>
      </header>

      {!view.firewallReady ? (
        <div className="flex gap-3 rounded-xl border border-ask-border bg-ask-soft px-4 py-3 text-[13.5px] text-ask-fg" data-testid="drive-no-firewall">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            Your organization has no firewall reporting in. The firewall stores the Google credential and creates the token your agents
            use. Create a secured agent first: it comes with one.
          </div>
        </div>
      ) : !view.firewallSupportsDrive ? (
        <div className="flex gap-3 rounded-xl border border-ask-border bg-ask-soft px-4 py-3 text-[13.5px] text-ask-fg" data-testid="drive-firewall-old">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div>Your firewall’s software is older than Drive folders. Update it from the Firewall page to use this page.</div>
        </div>
      ) : null}

      {/* The connection. One per organization, and the folders hang off it. */}
      <div className="rounded-xl border border-line bg-surface p-4" data-testid="drive-account">
        {account ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            {/* A 16rem basis, so on a phone the buttons wrap under the text instead of squeezing it. */}
            <div className="min-w-0 flex-[1_1_16rem]">
              {/* Which credential this is, said on the page rather than only inside the dialog: the
                  two reach very different things and somebody arriving later has to be able to tell
                  without opening anything. A service account's address is also copyable, because a
                  folder has to be shared with it; a borrowed account's is not, nothing is shared. */}
              {borrowed ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 truncate text-sm font-semibold text-ink">{account.accountLabel ?? "Your Google account"}</span>
                  <span className="shrink-0 rounded bg-bg-2 px-1.5 py-0.5 text-[11.5px] text-ink-2" data-testid="drive-account-source">
                    your connected Google account
                  </span>
                </div>
              ) : account.accountLabel ? (
                <>
                  <div className="text-[12px] font-medium text-ink-2" data-testid="drive-account-source">
                    Service account
                  </div>
                  <ServiceAccountAddress email={account.accountLabel} className="mt-1" data-testid="drive-account-address" />
                </>
              ) : (
                <div className="text-sm font-semibold text-ink" data-testid="drive-account-source">
                  A Google service account
                </div>
              )}
              <div className={cn("mt-1.5 text-[13px]", account.lastError ? TONE.block : account.state === "pending" ? TONE.ask : TONE.muted)}>
                {account.lastError ??
                  (account.state === "pending"
                    ? borrowed
                      ? "Waiting for your firewall to check the Google account"
                      : "Waiting for your firewall to check the key"
                    : account.canWrite
                      ? borrowed
                        ? "Connected, with write access. A folder in that account’s own Drive can be mounted read-write. One somebody shared read-only, or one under Computers in Drive for desktop, can’t."
                        : "Connected, with write access asked for. A service account owns no storage of its own. So a folder can only be mounted read-write on a shared drive, or with domain-wide delegation."
                      : "Connected, read-only. Agents can never change anything in Drive.")}
              </div>
              {borrowed ? (
                <Link href="/dashboard/integrations/google" className="mt-1 inline-flex items-center gap-1 text-[13px] text-ink-2 hover:text-ink hover:underline" data-testid="drive-account-google-link">
                  Manage the Google account <ExternalLink className="h-3 w-3" />
                </Link>
              ) : null}
            </div>
            {canManage ? (
              <div className="flex gap-2">
                <Button variant="ghost" size="sm" disabled={!!tracking} onClick={() => setDialog({ kind: "connect" })} data-testid="drive-reconnect">
                  {borrowed ? "Change connection" : "Replace key"}
                </Button>
                <Button variant="ghost" size="sm" className="text-block" disabled={!!tracking} onClick={() => setDialog({ kind: "forget" })} data-testid="drive-forget">
                  Disconnect
                </Button>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="text-center" data-testid="drive-empty">
            <FolderOpen className="mx-auto h-6 w-6 text-ink-2" />
            <div className="mt-2 text-sm font-semibold text-ink">Nothing connected yet</div>
            <p className="mx-auto mt-1 max-w-lg text-[13.5px] text-ink-2">
              {!canManage ? (
                "Nobody has connected Drive folders for this organization yet. An owner or admin can set them up."
              ) : googleOk ? (
                <>
                  Use the Google account you have already connected. It needs no setup, and is the only way an agent can{" "}
                  <strong className="font-semibold text-ink">change</strong> files in an ordinary My Drive folder. Or create a service account in
                  your own Google Cloud project and share folders with its address. That is narrower, and read-only outside Google Workspace.
                </>
              ) : (
                "Two ways: the Google account from the Google integration, or a service account. You create it in your own Google Cloud project and share folders with it. The first can write to an ordinary Drive folder; the second only ever sees what was shared with it."
              )}
            </p>
            {canManage ? (
              <Button className="mt-3" size="sm" disabled={!view.firewallReady || !view.firewallSupportsDrive} onClick={() => setDialog({ kind: "connect" })} data-testid="drive-connect">
                {googleOk ? "Connect Drive folders" : "Set up Drive folders"}
              </Button>
            ) : null}
          </div>
        )}
      </div>

      {tracking && tracking.status === "queued" ? (
        <div className="flex items-center gap-2 rounded-xl border border-line bg-surface px-4 py-3 text-[13.5px] text-ink-2" data-testid="drive-change-pending">
          <Loader2 className="h-4 w-4 animate-spin" />
          {state.note ?? "Sending the change to your firewall…"}
          {tracking.stuck ? (
            <Button variant="ghost" size="sm" className="ml-auto" onClick={() => void change.cancel()}>
              Cancel
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* The folders. */}
      {account && view.folders.length > 0 ? (
        <ul className="space-y-2" data-testid="drive-folders">
          {view.folders.map((f) => (
            <li key={f.id} className="rounded-xl border border-line bg-surface p-4" data-testid={`drive-folder-${f.name}`}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-semibold text-ink">{f.name}</span>
                    {/* What the folder IS right now, not what it was added as. A connection that can
                        no longer write holds its read-write folders read-only, and a badge still
                        saying "read and write" over a mount that refuses every save is the one thing
                        somebody would trust and be wrong about. */}
                    <span className={cn("rounded px-1.5 py-0.5 text-[11.5px]", f.mode === "rw" && canWrite ? "bg-ask/15 text-ask" : "bg-bg-2 text-ink-2")}>
                      {f.mode === "rw" ? (canWrite ? "read and write" : "read-only for now") : "read-only"}
                    </span>
                  </div>
                  <a className="mt-0.5 inline-flex items-center gap-1 text-[13px] text-ink-2 hover:text-ink hover:underline" href={f.url} target="_blank" rel="noreferrer">
                    Open in Drive <ExternalLink className="h-3 w-3" />
                  </a>
                  <div className="mt-0.5 font-mono text-[12px] text-ink-2">/home/controlclaw/drive/{f.name}</div>
                </div>
                {canManage ? (
                  <div className="flex gap-1">
                    <Button variant="ghost" size="sm" disabled={!!tracking} onClick={() => setDialog({ kind: "folder", editing: f })} data-testid={`drive-edit-${f.name}`}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="sm" className="text-block" disabled={!!tracking} onClick={() => setDialog({ kind: "remove", folder: f })} data-testid={`drive-remove-${f.name}`}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ) : null}
              </div>

              {view.agents.length > 0 ? (
                <div className="mt-3 space-y-1.5 border-t border-line pt-3">
                  {view.agents.map((a) => {
                    const mount = f.mounts.find((m) => m.vmId === a.vmId);
                    const line = mount ? mountLine(mount, view.account?.state === "active", view.account?.kind === "google_account") : null;
                    const key = `${f.id}:${a.vmId}`;
                    return (
                      <div key={a.vmId} className="flex items-center gap-3 text-[13px]">
                        {canManage ? (
                          <Switch
                            checked={!!mount}
                            disabled={!!tracking || rowBusy === key}
                            data-testid={`drive-mount-${f.name}-${a.vmId}`}
                            onCheckedChange={(v) => {
                              setRowBusy(key);
                              void change
                                .start(
                                  () => orpc.drive.assign({ folderRowId: f.id, vmId: a.vmId, attached: v }),
                                  `${v ? "Mounting" : "Unmounting"} ${f.name} on ${a.displayName || a.name}…`,
                                  { kind: v ? "assign" : "unassign" },
                                )
                                .finally(() => setRowBusy(null));
                            }}
                          />
                        ) : null}
                        <span className="min-w-0 flex-1 truncate text-ink">{a.displayName || a.name}</span>
                        {line ? <span className={cn("text-right", TONE[line.tone])}>{line.text}</span> : <span className="text-ink-2">not mounted</span>}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {/* What to do next, which is a different sentence per source: a service account needs the
          folder shared with its address first, and the connected account already has its own Drive. */}
      {account && view.folders.length === 0 ? (
        <DriveFoldersSteps borrowed={borrowed} email={account.accountLabel} canManage={canManage} onAdd={openAddFolder} addDisabled={addFolderDisabled} />
      ) : null}

      {/* What the page has to say out loud, not bury in a doc. */}
      {account ? (
        <div className="flex gap-3 rounded-xl border border-line bg-bg-2 px-4 py-3 text-[13px] text-ink-2" data-testid="drive-caveats">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-1">
            <p>
              A read-write folder is last-writer-wins. If the agent and you save the same file at once, one version is saved and the other
              is in that file’s version history in Drive.
            </p>
            <p>
              Deleting a file in a mounted folder deletes it in Drive. It goes to your bin, so you can recover it there. Google Docs, Sheets and
              Slides don’t appear at all: Drive keeps no file for them, and the export it offers is empty. A folder of only Google
              files looks empty on the agent.
            </p>
            {borrowed ? (
              <p data-testid="drive-caveat-reach">
                These mounts use your Google account, so the token your firewall adds reaches everything that account’s Drive access
                allows, not only the folders listed above. That is why we suggest a Google account made for the agents.
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      <ConnectDriveDialog
        open={dialog?.kind === "connect" && !codeChange}
        replacing={!!account}
        google={view.google}
        currentKind={account?.kind === "google_account" ? "google_account" : account ? "service_account" : null}
        state={state}
        onClose={() => {
          setDialog(null);
          setState(IDLE);
        }}
        onSubmit={(input: ConnectDriveSubmit) =>
          void change.start(
            () => orpc.drive.connect(input),
            input.kind === "google_account"
              ? "Checking your Google account with your firewall…"
              : account
                ? "Replacing the key…"
                : "Checking the key with your firewall…",
            { kind: account ? "replace" : "connect" },
          )
        }
      />

      <AddDriveFolderDialog
        open={dialog?.kind === "folder" && !codeChange}
        view={view}
        editing={dialog?.kind === "folder" ? dialog.editing : null}
        state={state}
        onClose={() => {
          setDialog(null);
          setState(IDLE);
        }}
        onSubmit={(input: DriveFolderSubmit) => {
          const editing = dialog?.kind === "folder" ? dialog.editing : null;
          void change.start(
            () =>
              editing
                ? orpc.drive.editFolder({ folderRowId: editing.id, name: input.name, mode: input.mode })
                : orpc.drive.addFolder({ folder: input.folder, name: input.name, mode: input.mode, vmIds: input.vmIds }),
            editing ? `Changing ${editing.name}…` : `Adding ${input.name}…`,
            { kind: editing ? "edit_folder" : "add_folder" },
          );
        }}
      />

      <AlertDialog open={dialog?.kind === "remove"} onOpenChange={(v) => !v && setDialog(null)}>
        <AlertDialogContent data-testid="drive-remove-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Stop mounting {dialog?.kind === "remove" ? dialog.folder.name : ""}?</AlertDialogTitle>
            <AlertDialogDescription>
              The folder disappears from every agent that had it. Nothing in Google Drive changes. Files an agent is still uploading get a
              minute to finish first, and ControlClaw tells you if some of them couldn’t.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const folder = dialog?.kind === "remove" ? dialog.folder : null;
                if (folder) void change.start(() => orpc.drive.removeFolder({ folderRowId: folder.id }), `Unmounting ${folder.name}…`, { kind: "remove_folder" });
              }}
            >
              Stop mounting it
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={dialog?.kind === "forget"} onOpenChange={(v) => !v && setDialog(null)}>
        <AlertDialogContent data-testid="drive-forget-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{borrowed ? "Stop using your Google account for Drive folders?" : "Disconnect Google Drive?"}</AlertDialogTitle>
            <AlertDialogDescription>
              {borrowed
                ? "This unmounts every folder from every agent, and your firewall stops using your Google account for Drive folders. The Google account itself stays connected: Gmail, Calendar and the rest keep working, and nothing in Google Drive changes."
                : "Your firewall deletes the key and unmounts every folder from every agent. Nothing in Google Drive changes. You can revoke the key yourself in the Cloud console at any time."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction onClick={() => void change.start(() => orpc.drive.forget(), "Disconnecting…", { kind: "forget" })}>Disconnect</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Gated on the status, like every other caller: the dialog opens on a non-null change, and a
          `queued` one has no code yet — it would put an empty 6-digit box over the panel's own
          "handing this to your firewall" line, and a trust-on-first-use change never asks at all. */}
      <ConfirmCodeDialog
        change={tracking?.status === "awaiting_code" ? tracking : null}
        state={state}
        onSubmit={change.confirm}
        onCancel={() => void change.cancel()}
      />
    </section>
  );
}
