"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, ExternalLink, Loader2, Network, ShieldAlert, XCircle } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { CopyButton } from "@/components/ui/copy-button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { useFirewallChange } from "@/app/(channels)/components/useFirewallChange";
import {
  TAILSCALE_AUTH_KEY_RE,
  TAILSCALE_KEYS_URL,
  TAILSCALE_SHELL_USER,
  type TailscaleChangeView,
  type TailscaleView,
} from "../lib/tailscale.schema";

/**
 * The Tailscale section of an agent's settings page: paste an auth key, the agent joins the
 * owner's own tailnet, and the command to get a shell on it is printed here.
 *
 * Self-contained like the Model and Channels panels — it takes the server-rendered view and
 * whether it may poll, and owns its own RPC calls.
 */

const POLL_ACTIVE_MS = 3_000;
const POLL_IDLE_MS = 30_000;

function useTailscaleChange(opts: { live: boolean; initial: TailscaleChangeView | null; onSettled: () => void | Promise<unknown> }) {
  return useFirewallChange<TailscaleChangeView>({
    live: opts.live,
    initial: opts.initial,
    onSettled: opts.onSettled,
    rpc: { getChange: orpc.tailscale.getChange, confirm: orpc.tailscale.confirm, cancel: orpc.tailscale.cancel },
    blank: (changeId) => ({
      id: changeId,
      vmId: "",
      kind: "join",
      summary: "",
      status: "queued",
      tofu: false,
      sentVia: null,
      attemptsLeft: null,
      expiresAt: null,
      error: null,
      createdAt: new Date().toISOString(),
      stuck: false,
    }),
  });
}

function JoinDialog({
  open,
  agentName,
  state,
  onClose,
  onSubmit,
}: {
  open: boolean;
  agentName: string;
  state: { busy: boolean; error: string | null; note: string | null };
  onClose: () => void;
  onSubmit: (input: { authKey: string; ssh: boolean }) => void;
}) {
  const [authKey, setAuthKey] = useState("");
  const [ssh, setSsh] = useState(true);
  useEffect(() => {
    if (!open) {
      setAuthKey("");
      setSsh(true);
    }
  }, [open]);
  const valid = TAILSCALE_AUTH_KEY_RE.test(authKey.trim());
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !state.busy && onClose()}>
      <DialogContent className="sm:max-w-[560px]" data-testid="tailscale-dialog-join">
        <DialogHeader>
          <DialogTitle>Put {agentName} on your Tailscale network</DialogTitle>
          <DialogDescription>
            Your firewall sends the key to the box, which uses it once to sign in. ControlClaw, your firewall and the box
            don’t keep it.
          </DialogDescription>
        </DialogHeader>
        <ol className="list-decimal space-y-1.5 pl-5 text-[13.5px] text-ink-2">
          <li>
            Open your{" "}
            <a
              href={TAILSCALE_KEYS_URL}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-1 text-brand-ink underline underline-offset-2"
              data-testid="tailscale-keys-link"
            >
              Tailscale admin console
              <ExternalLink className="h-3 w-3" />
            </a>{" "}
            and generate an auth key.
          </li>
          <li>
            Turn <strong className="text-ink">Reusable</strong> off and <strong className="text-ink">Ephemeral</strong> on,
            and give it a <strong className="text-ink">tag</strong>. A tagged node belongs to your tailnet, not to you
            personally: your ACLs decide who may reach it, and it doesn’t expire with your own login.
          </li>
          <li>Paste the key here. It looks like <code className="rounded bg-bg-2 px-1">tskey-auth-…</code>.</li>
        </ol>
        <div className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="ts-key">Auth key</Label>
            <Input
              id="ts-key"
              value={authKey}
              onChange={(e) => setAuthKey(e.target.value)}
              placeholder="tskey-auth-…"
              autoComplete="off"
              spellCheck={false}
              data-testid="tailscale-key-input"
            />
          </div>
          <label className="flex items-start gap-2.5 text-[13.5px] text-ink-2">
            <Checkbox checked={ssh} onCheckedChange={(v) => setSsh(v === true)} data-testid="tailscale-ssh-toggle" className="mt-0.5" />
            <span>
              <span className="font-medium text-ink">Turn on Tailscale SSH.</span> You get a shell on the box as{" "}
              <code className="rounded bg-bg-2 px-1">{TAILSCALE_SHELL_USER}</code>. Your tailnet’s ACLs decide who may
              log in, and your identity provider authenticates them. There is no SSH key, and none of it passes through
              ControlClaw.
            </span>
          </label>
        </div>
        {state.error ? (
          <div className="rounded-xl border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg" data-testid="tailscale-dialog-error">
            {state.error}
          </div>
        ) : state.note ? (
          <div className="rounded-xl border border-line bg-bg-2 px-3 py-2 text-[13px] text-ink-2">{state.note}</div>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={state.busy}>
            Cancel
          </Button>
          <Button
            onClick={() => onSubmit({ authKey: authKey.trim(), ssh })}
            disabled={!valid || state.busy}
            data-testid="tailscale-join-submit"
          >
            {state.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            Join the network
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface TailscaleSectionProps {
  initial: TailscaleView;
  live?: boolean;
}

export function TailscaleSection({ initial, live = true }: TailscaleSectionProps) {
  const [view, setView] = useState<TailscaleView>(initial);
  const [joinOpen, setJoinOpen] = useState(false);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const vmId = initial.vmId;
  const lastPendingId = useRef<string | null>(initial.pending?.id ?? null);

  const refresh = useCallback(async () => {
    if (!live) return view;
    try {
      const fresh = await orpc.tailscale.get({ vmId });
      setView(fresh);
      return fresh;
    } catch (error) {
      console.error("tailscale.get failed", error);
      return view;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, vmId]);

  const change = useTailscaleChange({ live, initial: initial.pending, onSettled: () => refresh() });
  const { tracking, state } = change;
  /** Once a code has been sent the change is the code dialog's; nothing else may be open over it. */
  const codeChange = tracking?.status === "awaiting_code" ? tracking : null;
  useEffect(() => {
    if (tracking?.status === "awaiting_code") setJoinOpen(false);
  }, [tracking?.status]);

  useEffect(() => {
    if (!live) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const loop = async () => {
      if (stopped) return;
      const fresh = await refresh();
      if (stopped) return;
      timer = setTimeout(loop, fresh.pending || fresh.state === "pending" ? POLL_ACTIVE_MS : POLL_IDLE_MS);
    };
    // The settings page renders this section from the box's last reported identity and leaves the
    // asking to us, so a deferred read is asked for now rather than in half a minute.
    timer = setTimeout(loop, initial.boxRead === "deferred" ? 0 : POLL_IDLE_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, refresh]);

  // A change started in another tab (or before this page loaded) still has to raise the dialog.
  useEffect(() => {
    if (view.pending && view.pending.id !== lastPendingId.current) {
      lastPendingId.current = view.pending.id;
      change.setTracking(view.pending);
    }
    if (!view.pending) lastPendingId.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.pending?.id]);

  const join = async (input: { authKey: string; ssh: boolean }) => {
    setJoinOpen(false);
    await change.start(() => orpc.tailscale.join({ vmId, ...input }), "Sending the key to your firewall…");
    void refresh();
  };

  /** Remote access on: the console makes the key, nothing to paste. */
  const turnOn = async () => {
    await change.start(() => orpc.remoteAccess.turnOnAgent({ vmId }), "Asking your firewall to put this agent on your tailnet…");
    void refresh();
  };

  const leave = async () => {
    setLeaveOpen(false);
    await change.start(() => orpc.tailscale.leave({ vmId }), "Asking the box to leave the network…");
    void refresh();
  };

  const joined = view.state === "joined";
  const node = view.node;
  const busy = !view.canManage || state.busy || !!tracking;
  // `blocked` is about JOINING — an unsecured box, or one that is not running. Leaving has none of
  // those conditions: the firewall tells the box to sign out, and an agent that is stopped or that
  // never should have joined is exactly the one somebody wants off the network.
  const joinDisabled = busy || !!view.blocked;

  return (
    <section id="tailscale" className="mt-9 scroll-mt-6" data-testid="agent-section-tailscale">
      <div className="mb-3">
        <h2 className="flex items-center gap-2 text-[17px] font-semibold text-ink">
          <Network className="h-[17px] w-[17px] text-ink-2" />
          Tailscale
        </h2>
        <p className="mt-1 max-w-[70ch] text-[13.5px] text-ink-2">
          Put this agent on your own Tailscale network (tailnet) and get a shell on it. Your access control lists (ACLs)
          and identity provider decide who gets in. ControlClaw has no key for it, and the traffic doesn’t pass through
          ControlClaw. We recommend this way to reach your agent.
        </p>
      </div>

      <div className="grid gap-4 rounded-[14px] border border-line bg-surface p-5" data-testid="tailscale-panel">
        {joined && node ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-allow" />
              <span className="text-[14px] font-semibold text-ink" data-testid="tailscale-state">
                On your network
              </span>
              <span
                className={cn(
                  "inline-flex h-[22px] items-center rounded-full border px-2 text-[12px] font-medium",
                  node.ssh ? "border-allow-border bg-allow-soft text-allow-fg" : "border-line bg-bg-2 text-ink-2",
                )}
                data-testid="tailscale-ssh-pill"
              >
                Tailscale SSH: {node.ssh ? "on" : "off"}
              </span>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="rounded-[10px] bg-bg-2 px-3 py-2">
                <div className="truncate font-mono text-[13px] text-ink" data-testid="tailscale-name" title={node.name ?? ""}>
                  {node.name ?? "—"}
                </div>
                <div className="text-[11.5px] uppercase tracking-[0.04em] text-ink-2">tailnet name</div>
              </div>
              <div className="rounded-[10px] bg-bg-2 px-3 py-2">
                <div className="truncate font-mono text-[13px] text-ink" data-testid="tailscale-ip">
                  {node.ip ?? "—"}
                </div>
                <div className="text-[11.5px] uppercase tracking-[0.04em] text-ink-2">address</div>
              </div>
            </div>
            {view.sshCommand ? (
              <div className="flex flex-wrap items-center gap-2 rounded-[10px] border border-line bg-bg-2 px-3 py-2">
                <code className="min-w-0 flex-1 truncate font-mono text-[13px] text-ink" data-testid="tailscale-ssh-command">
                  {view.sshCommand}
                </code>
                <CopyButton value={view.sshCommand} data-testid="tailscale-copy-command" />
              </div>
            ) : null}
            {!node.ssh ? (
              <p className="text-[13px] text-ink-2">
                Tailscale SSH is off: the box is on your tailnet but doesn’t accept shell logins. To turn it on, leave
                the network and join again with SSH on.
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2 border-t border-line/60 pt-4">
              <p className="mr-auto max-w-[60ch] text-[13px] text-ink-2">
                Leaving signs the box out of your tailnet. You don’t need a key, and nothing else about the agent changes.
              </p>
              <Button variant="outline" onClick={() => setLeaveOpen(true)} disabled={busy} data-testid="tailscale-leave">
                Leave the network
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[14px] font-semibold text-ink" data-testid="tailscale-state">
                {view.state === "pending" ? "Joining…" : "Not on a network"}
              </span>
              {view.state === "pending" ? <Loader2 className="h-4 w-4 animate-spin text-ink-2" /> : null}
            </div>
            {view.remoteAccess ? (
              <p className="max-w-[70ch] text-[13px] text-ink-2" data-testid="tailscale-remote-access">
                {!view.remoteAccess.oauth
                  ? "Remote access with Tailscale is on with an auth key, which stays with the console's own machine. To put agents on your tailnet, connect it with an OAuth client instead (Private cloud)."
                  : view.remoteAccess.canServe
                    ? "Remote access with Tailscale is on: Turn on puts this agent's pages on your tailnet, with a key the console makes. No Tailscale SSH."
                    : "Remote access with Tailscale is on, but your firewall needs an update first. Update it on the Firewall page."}
              </p>
            ) : null}
            <p className="max-w-[70ch] text-[13px] text-ink-2">
              To join, generate an auth key in your Tailscale admin console. The box signs in with it once, and nobody
              keeps a copy.
            </p>
            {view.blocked ? (
              <div className="flex gap-2 rounded-xl border border-ask-border bg-ask-soft px-3 py-2 text-[13px] text-ask-fg" data-testid="tailscale-blocked">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{view.blocked}</span>
              </div>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {view.remoteAccess?.canServe ? (
                <Button onClick={() => void turnOn()} disabled={joinDisabled} data-testid="tailscale-turn-on">
                  {state.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  Turn on
                </Button>
              ) : null}
              <Button variant={view.remoteAccess?.canServe ? "outline" : "default"} onClick={() => setJoinOpen(true)} disabled={joinDisabled} data-testid="tailscale-join">
                {state.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                Join your Tailscale network
              </Button>
            </div>
          </>
        )}

        {view.lastError && !state.error ? (
          <div className="flex gap-2 rounded-xl border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg" data-testid="tailscale-error">
            <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{view.lastError}</span>
          </div>
        ) : null}
        {state.error ? (
          <div className="rounded-xl border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg" data-testid="tailscale-error">
            {state.error}
          </div>
        ) : state.note ? (
          <div className="rounded-xl border border-line bg-bg-2 px-3 py-2 text-[13px] text-ink-2" data-testid="tailscale-note">
            {state.note}
          </div>
        ) : null}
      </div>

      <JoinDialog open={joinOpen && !codeChange} agentName={view.agentName} state={state} onClose={() => setJoinOpen(false)} onSubmit={(i) => void join(i)} />

      <AlertDialog open={leaveOpen} onOpenChange={setLeaveOpen}>
        <AlertDialogContent data-testid="tailscale-leave-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Take {view.agentName} off your Tailscale network?</AlertDialogTitle>
            <AlertDialogDescription>
              The box signs out of your tailnet and its shell access ends. The agent’s model, channels and files don’t
              change. You can join again with a new key any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it on the network</AlertDialogCancel>
            <Button variant="destructive" onClick={() => void leave()} data-testid="tailscale-leave-confirm">
              Leave the network
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <ConfirmCodeDialog
        change={codeChange}
        state={state}
        sender="Your firewall"
        onSubmit={change.confirm}
        onCancel={() => void change.cancel()}
        warning={
          tracking?.kind === "leave"
            ? "Confirming this signs the box out of the network named in the message. Anyone with a session open on it loses it."
            : "Confirming this puts the box on the network named in the message. Anyone your ACLs allow can then log in to it."
        }
      />
    </section>
  );
}
