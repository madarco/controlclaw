"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ExternalLink, Laptop, Loader2, Monitor, Network, ShieldAlert, ShieldCheck, Trash2, X } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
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
import { MAC_APP_DOCS_URL, MAC_GATEWAY_PORT, type DeviceChangeView, type MacAppView, type PairedDeviceView, type PendingDeviceView } from "../lib/mac.schema";

/**
 * The "Connect the Mac app" section of an agent's settings page: what to type into the OpenClaw Mac
 * app to reach this agent over the owner's own tailnet, and who is allowed to.
 *
 * Self-contained like the Tailscale and Channels panels — it takes the server-rendered view and
 * whether it may poll, and owns its own RPC calls.
 */

const POLL_ACTIVE_MS = 3_000;
const POLL_IDLE_MS = 20_000;

/** A pending request is the one thing on this page somebody is waiting on, so it polls faster. */
function pollFor(view: MacAppView): number {
  return view.change || view.pending.length > 0 ? POLL_ACTIVE_MS : POLL_IDLE_MS;
}

function useDeviceChange(opts: { live: boolean; initial: DeviceChangeView | null; onSettled: () => void | Promise<unknown> }) {
  return useFirewallChange<DeviceChangeView>({
    live: opts.live,
    initial: opts.initial,
    onSettled: opts.onSettled,
    rpc: { getChange: orpc.mac.getChange, confirm: orpc.mac.confirm, cancel: orpc.mac.cancel },
    blank: (changeId) => ({
      id: changeId,
      vmId: "",
      kind: "approve",
      targetId: "",
      targetLabel: null,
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

function when(iso: string | null): string {
  if (!iso) return "—";
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return "just now";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

const KIND_LABEL: Record<PendingDeviceView["kind"], string> = {
  operator: "Operator",
  node: "Node",
  browser: "Console browser",
  other: "Client",
};

function DeviceIcon({ kind }: { kind: PendingDeviceView["kind"] }) {
  if (kind === "node") return <Network className="h-4 w-4 text-ink-2" />;
  if (kind === "browser") return <Monitor className="h-4 w-4 text-ink-2" />;
  return <Laptop className="h-4 w-4 text-ink-2" />;
}

function Meta({ children }: { children: React.ReactNode }) {
  return <span className="text-[12.5px] text-ink-2">{children}</span>;
}

/** One line of the connect settings, with the value in a mono box and a copy button. */
function SettingRow({ label, value, testid }: { label: string; value: string; testid: string }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-[10px] border border-line bg-bg-2 px-3 py-2">
      <span className="w-[112px] shrink-0 text-[12.5px] uppercase tracking-[0.04em] text-ink-2">{label}</span>
      <code className="min-w-0 flex-1 truncate font-mono text-[13px] text-ink" data-testid={testid} title={value}>
        {value}
      </code>
      <CopyButton value={value} data-testid={`${testid}-copy`} />
    </div>
  );
}

export interface MacAppSectionProps {
  initial: MacAppView;
  live?: boolean;
}

export function MacAppSection({ initial, live = true }: MacAppSectionProps) {
  const [view, setView] = useState<MacAppView>(initial);
  const [removing, setRemoving] = useState<PairedDeviceView | null>(null);
  const vmId = initial.vmId;
  const lastChangeId = useRef<string | null>(initial.change?.id ?? null);

  const refresh = useCallback(async () => {
    if (!live) return view;
    try {
      const fresh = await orpc.mac.get({ vmId });
      setView(fresh);
      return fresh;
    } catch (error) {
      console.error("mac.get failed", error);
      return view;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, vmId]);

  const change = useDeviceChange({ live, initial: initial.change, onSettled: () => refresh() });
  const { tracking, state } = change;
  /** Once a code has been sent the change is the code dialog's; nothing else may be open over it. */
  const codeChange = tracking?.status === "awaiting_code" ? tracking : null;
  useEffect(() => {
    if (tracking?.status === "awaiting_code") setRemoving(null);
  }, [tracking?.status]);

  useEffect(() => {
    if (!live) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const loop = async () => {
      if (stopped) return;
      const fresh = await refresh();
      if (stopped) return;
      timer = setTimeout(loop, pollFor(fresh));
    };
    // The settings page renders this section without asking the box, and leaves the asking to us,
    // so a deferred read is asked for now rather than in twenty seconds.
    timer = setTimeout(loop, initial.boxRead === "deferred" ? 0 : POLL_IDLE_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, refresh]);

  // A change started in another tab (or before this page loaded) still has to raise the dialog.
  useEffect(() => {
    if (view.change && view.change.id !== lastChangeId.current) {
      lastChangeId.current = view.change.id;
      change.setTracking(view.change);
    }
    if (!view.change) lastChangeId.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.change?.id]);

  const busy = !view.canManage || state.busy || !!tracking || !!view.blocked;

  const act = async (run: () => Promise<{ changeId: string }>, note: string) => {
    await change.start(run, note);
    void refresh();
  };

  const approve = (d: PendingDeviceView) => void act(() => orpc.mac.approve({ vmId, requestId: d.requestId }), `Asking your firewall to confirm ${d.name}…`);
  const reject = (d: PendingDeviceView) => void act(() => orpc.mac.reject({ vmId, requestId: d.requestId }), `Asking your firewall to confirm refusing ${d.name}…`);
  const remove = (d: PairedDeviceView) => {
    setRemoving(null);
    void act(() => orpc.mac.remove({ vmId, deviceId: d.deviceId }), `Asking your firewall to confirm cutting off ${d.name}…`);
  };

  return (
    <section id="mac-app" className="mt-9 scroll-mt-6" data-testid="agent-section-mac">
      <div className="mb-3">
        <h2 className="flex items-center gap-2 text-[17px] font-semibold text-ink">
          <Laptop className="h-[17px] w-[17px] text-ink-2" />
          Connect the Mac app
        </h2>
        <p className="mt-1 max-w-[70ch] text-[13.5px] text-ink-2">
          Control this agent from the OpenClaw app on your Mac, over your own Tailscale network. The app connects
          through an SSH tunnel, so the agent has no public port and the session doesn’t pass through ControlClaw.
          The Devices list below shows every device that can reach the agent, and you can cut any of them off.
        </p>
      </div>

      {view.connect ? (
        <div className="grid gap-4 rounded-[14px] border border-line bg-surface p-5 [&>*]:min-w-0" data-testid="mac-connect-panel">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-allow" />
            <span className="text-[14px] font-semibold text-ink">Ready to connect</span>
          </div>
          <ol className="list-decimal space-y-1.5 pl-5 text-[13.5px] text-ink-2">
            <li>
              In the Mac app, open <strong className="text-ink">Settings → Gateway</strong> and choose{" "}
              <strong className="text-ink">SSH</strong> as the connection mode.
            </li>
            <li>Type the two values below.</li>
            <li>
              Paste the agent’s <strong className="text-ink">gateway token</strong>. To read it, run the token command
              below over the same Tailscale shell. The token stays on the box, and ControlClaw never has it.
            </li>
            <li>
              Connect. The Mac appears under <strong className="text-ink">Devices</strong> below, and you can cut it off
              from there any time.
            </li>
          </ol>
          <div className="grid gap-2 [&>*]:min-w-0">
            <SettingRow label="SSH target" value={view.connect.sshTarget} testid="mac-ssh-target" />
            <SettingRow label="Gateway port" value={String(view.connect.port)} testid="mac-gateway-port" />
            <SettingRow label="Gateway token" value={view.connect.tokenCommand} testid="mac-token-command" />
          </div>
          <p className="max-w-[70ch] text-[12.5px] text-ink-2">
            The token command only prints the token. It doesn’t send it anywhere. A Mac with this token can control
            the agent until you cut the device off below or rotate the token on the box.
          </p>
          <details className="group">
            <summary className="cursor-pointer text-[13px] text-ink-2 underline underline-offset-2 hover:text-ink">
              Use the command line (CLI) instead
            </summary>
            <div className="mt-2 flex flex-wrap items-center gap-2 rounded-[10px] border border-line bg-bg-2 px-3 py-2">
              <code className="min-w-0 flex-1 truncate font-mono text-[13px] text-ink" data-testid="mac-cli-command">
                {view.connect.cliCommand}
              </code>
              <CopyButton value={view.connect.cliCommand} data-testid="mac-cli-copy" />
            </div>
            <p className="mt-2 max-w-[70ch] text-[12.5px] text-ink-2">
              This command forwards the agent’s gateway to <code className="rounded bg-bg-2 px-1">127.0.0.1:{MAC_GATEWAY_PORT}</code> on
              your Mac. Any OpenClaw client can connect to it while the tunnel is open.
            </p>
          </details>
          <a
            href={MAC_APP_DOCS_URL}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex w-fit items-center gap-1 text-[13px] text-brand-ink underline underline-offset-2"
            data-testid="mac-docs-link"
          >
            Read OpenClaw’s guide to remote mode
            <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      ) : (
        <div className="grid gap-3 rounded-[14px] border border-line bg-surface p-5 [&>*]:min-w-0" data-testid="mac-needs-tailscale">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-ask" />
            <span className="text-[14px] font-semibold text-ink">Put the agent on your Tailscale network first</span>
          </div>
          <p className="max-w-[70ch] text-[13px] text-ink-2">
            The agent has no public port, so the Mac app finds it by its name on your Tailscale network. In the{" "}
            <strong className="text-ink">Tailscale</strong> section above, join the network with{" "}
            <strong className="text-ink">Tailscale SSH</strong> on. The connection settings then appear here.
          </p>
          <div>
            <Button variant="outline" asChild data-testid="mac-goto-tailscale">
              <a href="#tailscale">Go to Tailscale</a>
            </Button>
          </div>
        </div>
      )}

      {/* Devices. Shown whether or not the agent is on a tailnet: a device paired earlier does not
          go away when the box leaves the network, and an owner looking for what can reach their
          agent must be able to find it here either way. */}
      <div className="mt-4 grid gap-4 rounded-[14px] border border-line bg-surface p-5 [&>*]:min-w-0" data-testid="mac-devices-panel">
        <div>
          <h3 className="text-[14px] font-semibold text-ink">Devices</h3>
          <p className="mt-1 max-w-[70ch] text-[13px] text-ink-2">
            Every device that has asked to control this agent, and every device allowed to. An approved device has the
            same control over the agent as you do. Approving, refusing or cutting off a device needs a code from your
            firewall.
          </p>
        </div>

        {view.blocked ? (
          <div className="flex gap-2 rounded-xl border border-ask-border bg-ask-soft px-3 py-2 text-[13px] text-ask-fg" data-testid="mac-blocked">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{view.blocked}</span>
          </div>
        ) : null}

        {view.listError ? (
          <div
            className={cn(
              "rounded-xl border px-3 py-2 text-[13px]",
              view.listError.busy ? "border-line bg-bg-2 text-ink-2" : "border-block-border bg-block-soft text-block-fg",
            )}
            data-testid="mac-list-error"
          >
            {view.listError.message}
          </div>
        ) : view.boxRead === "deferred" && !view.blocked ? (
          // The page rendered before anyone asked the box; the first poll is already on its way.
          // Without this the panel is blank on first paint, which reads as "nothing is paired".
          <div className="flex items-center gap-2 rounded-xl border border-line bg-bg-2 px-3 py-2 text-[13px] text-ink-2" data-testid="mac-asking">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            Asking the agent which devices it knows about…
          </div>
        ) : view.boxRead === "unreachable" && !view.blocked ? (
          <div className="rounded-xl border border-line bg-bg-2 px-3 py-2 text-[13px] text-ink-2" data-testid="mac-unreachable">
            The agent hasn’t answered yet, so this list may be out of date.
          </div>
        ) : null}

        {view.pending.length > 0 ? (
          <div className="grid gap-2 [&>*]:min-w-0" data-testid="mac-pending-list">
            <div className="text-[12.5px] font-medium uppercase tracking-[0.04em] text-ink-2">
              Waiting for you ({view.pending.length})
            </div>
            {view.pending.map((d) => (
              <div
                key={d.requestId}
                className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[10px] border border-ask-border bg-ask-soft px-3 py-2.5"
                data-testid="mac-pending-row"
              >
                <DeviceIcon kind={d.kind} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-medium text-ink" data-testid="mac-pending-name">
                    {d.name}
                  </div>
                  <Meta>
                    {[KIND_LABEL[d.kind], d.platform, `asked ${when(d.at)}`].filter(Boolean).join(" · ")}
                  </Meta>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Button size="sm" variant="outline" onClick={() => reject(d)} disabled={busy} data-testid="mac-reject">
                    <X className="h-3.5 w-3.5" />
                    Refuse
                  </Button>
                  <Button size="sm" onClick={() => approve(d)} disabled={busy} data-testid="mac-approve">
                    <Check className="h-3.5 w-3.5" />
                    Approve
                  </Button>
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {view.paired.length > 0 ? (
          <div className="grid gap-2 [&>*]:min-w-0" data-testid="mac-paired-list">
            <div className="text-[12.5px] font-medium uppercase tracking-[0.04em] text-ink-2">
              Approved ({view.paired.length})
            </div>
            {view.paired.map((d) => (
              <div
                key={d.deviceId}
                className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[10px] border border-line bg-bg-2 px-3 py-2.5"
                data-testid="mac-paired-row"
              >
                <DeviceIcon kind={d.kind} />
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-[13.5px] font-medium text-ink" data-testid="mac-paired-name">
                      {d.name}
                    </span>
                    {d.connected ? (
                      <span
                        className="inline-flex h-[20px] shrink-0 items-center rounded-full border border-allow-border bg-allow-soft px-1.5 text-[11.5px] font-medium text-allow-fg"
                        data-testid="mac-paired-connected"
                      >
                        connected
                      </span>
                    ) : null}
                  </div>
                  <Meta>
                    {[KIND_LABEL[d.kind], d.platform, `approved ${when(d.approvedAt)}`, d.connected ? null : `last seen ${when(d.lastSeenAt)}`]
                      .filter(Boolean)
                      .join(" · ")}
                  </Meta>
                </div>
                {/* `shrink-0` is right for a button and wrong for a sentence: the explanation below
                    is a whole line of prose, so it wraps under the row instead of sitting in the
                    action column and pushing the page wider than the phone it is read on. */}
                {d.removeBlocked ? null : (
                  <div className="flex shrink-0 items-center gap-2">
                    <Button size="sm" variant="outline" onClick={() => setRemoving(d)} disabled={busy} data-testid="mac-remove">
                      <Trash2 className="h-3.5 w-3.5" />
                      Cut off
                    </Button>
                  </div>
                )}
                {d.removeBlocked ? (
                  <p className="w-full text-[12.5px] text-ink-2" data-testid="mac-remove-blocked">
                    {d.removeBlocked}
                  </p>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}

        {view.pending.length === 0 && view.paired.length === 0 && !view.listError && view.boxRead === "ok" ? (
          <p className="text-[13px] text-ink-2" data-testid="mac-devices-empty">
            No devices yet. Connect the Mac app to this agent and it appears here.
          </p>
        ) : null}

        {state.error ? (
          <div className="rounded-xl border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg" data-testid="mac-error">
            {state.error}
          </div>
        ) : state.note ? (
          <div className="rounded-xl border border-line bg-bg-2 px-3 py-2 text-[13px] text-ink-2" data-testid="mac-note">
            {state.note}
          </div>
        ) : null}
      </div>

      <AlertDialog open={!!removing} onOpenChange={(o) => !o && setRemoving(null)}>
        <AlertDialogContent data-testid="mac-remove-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Cut {removing?.name ?? "this device"} off from {view.agentName}?</AlertDialogTitle>
            <AlertDialogDescription>
              It loses its session at once and can’t reconnect until you approve it again. Nothing else about the agent
              changes. Your firewall asks you to confirm with a code.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it approved</AlertDialogCancel>
            <Button variant="destructive" onClick={() => removing && remove(removing)} data-testid="mac-remove-confirm">
              Cut off device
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
          tracking?.kind === "approve"
            ? "Confirming this lets the device named in the message control this agent until you cut it off. It can read the agent’s files, run its tools and spend its model budget."
            : "Confirming this cuts the device named in the message off from the agent at once."
        }
      />
    </section>
  );
}
