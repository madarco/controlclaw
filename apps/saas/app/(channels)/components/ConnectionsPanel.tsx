"use client";

import { NativeSelect } from "@/components/ui/native-select";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ChevronDown, Loader2, MessageSquare, Plus, Send, ShieldAlert, ShieldCheck, Trash2, UserCheck, XCircle } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Card, Sec } from "@/app/(dashboard)/components/console-ui";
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
import type { AgentChannelType } from "@/lib/db/schema/channels";
import { channelName, type ConnectionView, type ConnectionsView, type PendingPairingView } from "../lib/channels.schema";
import { ConfirmCodeDialog, SlackDialog, TelegramDialog, WhatsappDialog } from "./ChannelDialogs";
import { ChannelConnectedBanner, pairingStepProps, usePairingSession } from "@controlclaw/console-ui/firewall/channels";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { ChangeHistory, ICON, RefreshButton, statusLine } from "./ChannelBits";
import { useChannelChange } from "./useChannelChange";
import { IDLE } from "./useFirewallChange";
import { closingCancels } from "../lib/firewall-change";
import { agentsToRead, emptyAgentRead, isReadableAgent, mergeAgentRead, mergeDatabaseView } from "../lib/connections-live";
import type { BoxRead } from "@/app/(vm)/lib/box-read";
import { StatusPill } from "@/app/(dashboard)/components/StatusPill";

/** Poll cadence: fast while a change or a QR is live, relaxed otherwise. */
const POLL_ACTIVE_MS = 3_000;
const POLL_IDLE_MS = 20_000;

type Dialog =
  | { kind: "telegram" }
  | { kind: "slack" }
  | { kind: "whatsapp" }
  | { kind: "replace"; connection: ConnectionView }
  | { kind: "remove"; connection: ConnectionView }
  | null;

export interface ConnectionsPanelProps {
  initial: ConnectionsView;
  /** Demo pages pass false so the panel never calls the RPC. */
  live?: boolean;
  /** The demo renders one panel per fixture and supplies its own headings. */
  header?: boolean;
}

export function ConnectionsPanel({ initial, live = true, header = true }: ConnectionsPanelProps) {
  const [view, setView] = useState<ConnectionsView>(initial);
  const [dialog, setDialog] = useState<Dialog>(null);
  // The WhatsApp link this dialog session is about: which agent it is being linked on, and which
  // connection (a re-link or a move) — so an old "connected" state from a previous link is not
  // mistaken for a login in progress.
  const [wa, setWa] = useState<{ vmId: string | null; connectionId?: string } | null>(null);
  const lastPendingId = useRef<string | null>(initial.pending?.id ?? null);
  /** The latest view and WhatsApp target, for the poll loop, which outlives any one render. */
  const viewRef = useRef(view);
  const waVmId = useRef<string | null>(null);
  useEffect(() => {
    viewRef.current = view;
  }, [view]);
  useEffect(() => {
    waVmId.current = wa?.vmId ?? null;
  }, [wa?.vmId]);
  /**
   * Box reads in flight, per agent. A poll does not stack a second read on a box still working
   * through the first, and a Try again joins the read already out rather than starting another.
   */
  const inFlight = useRef(new Map<string, Promise<void>>());
  /** Per agent, the newest read asked for. An answer to an older one is dropped, never merged. */
  const latest = useRef(new Map<string, number>());
  /** Whether the first box reads have gone out; set when they do, so StrictMode's remount skips them. */
  const asked = useRef(false);
  /** A connect dialog is waiting for the first request: poll at the fast cadence. */
  const pairingOn = useRef(false);

  /** The database's answer; what the boxes said stays until they say something else. */
  const refreshDatabase = useCallback(async (): Promise<ConnectionsView> => {
    if (!live) return viewRef.current;
    try {
      const fresh = await orpc.channels.listConnections({ readBox: false });
      setView((prev) => mergeDatabaseView(prev, fresh));
      return fresh;
    } catch (error) {
      console.error("channels.listConnections failed", error);
      return viewRef.current;
    }
  }, [live]);

  /**
   * One agent's box. Its cards update when it answers, whatever the other boxes are doing. `again`
   * is for a read that must start after something changed (a change landed, Refresh): it asks
   * straight away and the read already out, asked before the change, is superseded. Waiting for
   * that one first would cost a quiet box two timeouts.
   */
  const readAgent = useCallback(
    (vmId: string, again = false): Promise<void> => {
      if (!live) return Promise.resolve();
      const out = inFlight.current.get(vmId);
      if (out && !again) return out;
      const n = (latest.current.get(vmId) ?? 0) + 1;
      latest.current.set(vmId, n);
      const current = () => latest.current.get(vmId) === n;
      const read = orpc.channels
        .readAgentBox({ vmId })
        .then((r) => {
          if (current()) setView((v) => mergeAgentRead(v, r));
        })
        .catch((error) => {
          console.error("channels.readAgentBox failed", error);
          if (current()) setView((v) => mergeAgentRead(v, emptyAgentRead(vmId, "unreachable")));
        })
        .finally(() => {
          if (inFlight.current.get(vmId) === read) inFlight.current.delete(vmId);
        });
      inFlight.current.set(vmId, read);
      return read;
    },
    [live],
  );

  /** Every box worth reading, in parallel. Resolves when the slowest has settled. */
  const readAgents = useCallback(
    (v: ConnectionsView, again = false) => Promise.all(agentsToRead(v, waVmId.current).map((vmId) => readAgent(vmId, again))),
    [readAgent],
  );

  const refresh = useCallback(async () => {
    const fresh = await refreshDatabase();
    await readAgents(fresh, true);
  }, [refreshDatabase, readAgents]);

  /** The pairing step a connect dialog moves on to once its channel is on an agent. */
  const pairing = usePairingSession();
  /** The linked WhatsApp number, kept once a box read has said it: the database view does not carry it. */
  const [waNumber, setWaNumber] = useState<string | null>(null);

  const change = useChannelChange({
    live,
    initial: initial.pending,
    onSettled: () => refresh(),
    // The form that started the change has nothing left to show once it lands: the toast says so
    // and the card behind it is already right. WhatsApp is the exception — its dialog IS the QR.
    // A new channel on an agent is the other: its dialog moves on to pairing, and closes once the
    // first request is approved there.
    onDone: (c) => {
      const next = pairing.onChangeDone(c);
      if (next === "pairing" && (c.channelType === "telegram" || c.channelType === "slack")) setDialog({ kind: c.channelType });
      else if (next === "paired") {
        setWa(null);
        setDialog(null);
      } else setDialog((d) => (d?.kind === "whatsapp" ? d : null));
    },
  });
  const { tracking, state, setState } = change;

  // The server renders with every box deferred, so the first ask is this one, straight away and to
  // every box at once.
  useEffect(() => {
    if (!live || asked.current) return;
    asked.current = true;
    void readAgents(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live]);

  useEffect(() => {
    if (!live) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const loop = async () => {
      if (stopped) return;
      const fresh = await refreshDatabase();
      if (stopped) return;
      // Not awaited: the next round is timed off the database, not off the slowest box.
      void readAgents(fresh);
      // A plugin install runs for minutes; at the idle interval the card would look stuck.
      const installing = fresh.connections.some((c) => c.boxStatus?.setup?.state === "installing");
      const fast =
        !!fresh.pending ||
        installing ||
        dialog?.kind === "whatsapp" ||
        pairingOn.current ||
        Object.values(viewRef.current.whatsappLogins).some((l) => l.state === "qr" || l.state === "installing");
      timer = setTimeout(loop, fast ? POLL_ACTIVE_MS : POLL_IDLE_MS);
    };
    timer = setTimeout(loop, POLL_ACTIVE_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [live, refreshDatabase, readAgents, dialog?.kind]);

  // A change started elsewhere (another tab, the agent page) shows up here too.
  useEffect(() => {
    if (view.pending && view.pending.id !== lastPendingId.current) {
      lastPendingId.current = view.pending.id;
      change.setTracking(view.pending);
    }
    if (!view.pending) lastPendingId.current = null;
  }, [view.pending]); // eslint-disable-line react-hooks/exhaustive-deps

  // The code dialog takes over from a token dialog; the WhatsApp dialog stays until it is linked,
  // and a dialog on its pairing step stays behind the code dialog, to come back if it is cancelled.
  useEffect(() => {
    if (tracking?.status === "awaiting_code") setDialog((d) => (d?.kind === "whatsapp" || pairing.session ? d : null));
  }, [tracking?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const codeChange = tracking?.status === "awaiting_code" ? tracking : null;
  const canAct = view.canManage && view.firewall.reachable && !tracking;
  const waLogin = wa?.vmId ? (view.whatsappLogins[wa.vmId] ?? null) : null;

  // A new WhatsApp number (not a move or a re-link) pairs like a new bot, once it is linked.
  const waNew = dialog?.kind === "whatsapp" && wa?.vmId && !wa.connectionId ? view.connections.find((c) => c.type === "whatsapp" && c.assignedVm?.vmId === wa.vmId) : undefined;
  const waSelf = waNew?.boxStatus?.self ?? null;
  useEffect(() => {
    if (waSelf) setWaNumber(waSelf);
  }, [waSelf]);
  useEffect(() => {
    if (waNew && waLogin?.state === "connected" && pairing.session?.connectionId !== waNew.id)
      pairing.begin({ type: "whatsapp", connectionId: waNew.id, vmId: waNew.assignedVm!.vmId, start: { type: "whatsapp", number: null } });
  }, [waNew?.id, waLogin?.state]); // eslint-disable-line react-hooks/exhaustive-deps
  pairingOn.current = !!pairing.session && !!dialog;

  /** Approve somebody on a connection: from its card, or from a connect dialog's pairing step. */
  const approve = (c: Pick<ConnectionView, "id" | "type">, p: PendingPairingView) =>
    void change.start(
      () => orpc.channels.approvePairing({ connectionId: c.id, code: p.code, senderId: p.senderId, label: p.label ?? undefined }),
      `Approving ${p.label ?? p.senderId}…`,
      { connectionId: c.id, channelType: c.type, kind: "approve_pairing" },
    );

  /** The pairing step's props for the dialog of this type, or null when it is not pairing. */
  const pairingFor = (type: AgentChannelType) => {
    const s = pairing.session;
    if (!s || s.type !== type) return null;
    const agent = view.agents.find((a) => a.vmId === s.vmId);
    const read = view.boxReads[s.vmId];
    return pairingStepProps({
      session: s,
      start: s.type === "whatsapp" ? { type: "whatsapp", number: waNumber } : undefined,
      agentName: agent ? agent.displayName || agent.name : null,
      pairings: view.pairings,
      boxRead: read?.boxRead ?? "deferred",
      pairingsError: read?.pairingsError ?? null,
      state,
      tracking,
      canApprove: canAct,
      onApprove: (p) => approve({ id: s.connectionId, type: s.type }, p),
      onClose: closePairing,
    });
  };
  /** Closing mid-way leaves the request where it always was: on the connection's card. */
  function closePairing() {
    pairing.end();
    setWa(null);
    setWaNumber(null);
    setDialog(null);
    setState(IDLE);
  }

  /** Agents that do not already have a connection of this type. */
  const freeFor = (type: AgentChannelType, exceptId?: string) =>
    view.agents.filter((a) => !a.connections.some((c) => c.type === type && c.id !== exceptId));
  // With one agent, a new channel goes on it by default, so the dialog moves on to pairing. With
  // several, nothing is picked for the person.
  const soleAgent = view.agents.length === 1 ? view.agents[0].vmId : undefined;

  return (
    <div className="grid grid-cols-1 gap-4" data-testid="connections-panel">
      {/* One primary action, as the redesign has it: which kind of channel is a choice inside it.
          It sits in the page header, which is why this component owns the header. */}
      {header ? (
        <PageHead
        title="Channels"
        sub="Connect Telegram, Slack or WhatsApp once for your organization, then choose which agent answers on it. Your firewall keeps the tokens, not ControlClaw."
        actions={
          <div className="flex flex-wrap items-center gap-2" data-testid="connections-add">
            <RefreshButton onRefresh={refresh} testId="connections-refresh" />
            <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="brand" className="h-[38px] gap-[7px] rounded-[10px] px-[15px]" disabled={!canAct} data-testid="connections-add-trigger">
              <Plus className="h-[15px] w-[15px]" /> Add channel
              <ChevronDown className="h-3.5 w-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-[240px]">
            <DropdownMenuItem
              className="cursor-pointer items-start gap-2.5"
              onSelect={() => (setState(IDLE), setDialog({ kind: "telegram" }))}
              data-testid="connections-add-telegram"
            >
              <Send className="mt-0.5 h-4 w-4 text-ink-2" />
              <span>
                <span className="block">Telegram</span>
                <span className="block text-[11.5px] text-ink-2">A bot from @BotFather</span>
              </span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className="cursor-pointer items-start gap-2.5"
              onSelect={() => (setState(IDLE), setDialog({ kind: "slack" }))}
              data-testid="connections-add-slack"
            >
              <MessageSquare className="mt-0.5 h-4 w-4 text-ink-2" />
              <span>
                <span className="block">Slack</span>
                <span className="block text-[11.5px] text-ink-2">Your own Slack app</span>
              </span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className="cursor-pointer items-start gap-2.5"
              disabled={view.agents.length === 0}
              onSelect={() => (setState(IDLE), setWa({ vmId: null }), setDialog({ kind: "whatsapp" }))}
              data-testid="connections-add-whatsapp"
            >
              <MessageSquare className="mt-0.5 h-4 w-4 text-ink-2" />
              <span>
                <span className="block">WhatsApp</span>
                <span className="block text-[11.5px] text-ink-2">
                  {view.agents.length === 0 ? "Create an agent first" : "Link a phone number"}
                </span>
              </span>
            </DropdownMenuItem>
          </DropdownMenuContent>
            </DropdownMenu>
          </div>
          }
        />
      ) : null}

      {pairing.connected ? <ChannelConnectedBanner type={pairing.connected} onDismiss={pairing.dismissConnected} /> : null}

      {!view.firewall.reachable && (
        <div className="flex gap-3 rounded-xl border border-ask-border bg-ask-soft px-4 py-3 text-[13.5px] text-ask-fg" data-testid="channels-no-firewall">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            {view.firewall.state === "none" || view.firewall.state === "inactive"
              ? "Your organization has no firewall yet, so you can’t set up channels. Create a secured agent first: it comes with one."
              : view.firewall.state === "starting"
                ? "Your firewall is still starting. You can set up channels once it reports in."
                : "Your firewall hasn’t reported in recently. Channel changes go through it, so they wait until it’s back."}{" "}
            <Link href="/dashboard/firewall" className="font-medium underline">
              Open Firewall
            </Link>
          </div>
        </div>
      )}


      {view.pairingsError && (
        // An agent that could not be asked who is waiting. Said once for the page: the cards below
        // show no pending request either way, and silence would read as "nobody is waiting".
        <div
          className={cn(
            "flex items-center gap-2 rounded-xl border px-4 py-3 text-[13.5px]",
            view.pairingsError.busy ? "border-line bg-surface text-ink-2" : "border-block-border bg-block-soft text-block-fg",
          )}
          data-testid="connections-pairings-error"
        >
          {view.pairingsError.busy ? <Loader2 className="h-4 w-4 shrink-0 animate-spin" /> : <AlertTriangle className="h-4 w-4 shrink-0" />}
          {view.pairingsError.message}
        </div>
      )}

      {view.connections.length === 0 ? (
        <div className="rounded-xl border border-line bg-surface p-6 text-center" data-testid="connections-empty" data-tour="channels-list">
          <MessageSquare className="mx-auto h-6 w-6 text-ink-2" />
          <div className="mt-2 text-sm font-semibold text-ink">Connect at least one channel</div>
          <p className="mx-auto mt-1 max-w-md text-[13.5px] text-ink-2" data-testid="connections-empty-codes">
            Your firewall sends security codes through your channels. You need a code to make secure changes to your firewall and
            agents, like updates. With no channel, nobody gets one.
          </p>
          <p className="mx-auto mt-2 max-w-md text-[13.5px] text-ink-2">
            Press Add channel to connect a Telegram bot, a Slack app or a WhatsApp number. Then choose the agent that answers on it.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2" data-tour="channels-list">
          {view.connections.map((c) => (
            <ConnectionCard
              key={c.id}
              connection={c}
              agents={freeFor(c.type, c.id)}
              canAct={canAct}
              canRemove={view.canManage && !tracking}
              pairings={view.pairings.filter((p) => p.connectionId === c.id)}
              boxRead={c.state !== "orphaned" && c.assignedVm && isReadableAgent(c.assignedVm) ? (view.boxReads[c.assignedVm.vmId]?.boxRead ?? "deferred") : null}
              onRetry={() => (c.assignedVm ? readAgent(c.assignedVm.vmId) : Promise.resolve())}
              onAssign={(vmId) => {
                // Moving a WhatsApp number means scanning again on the target, so the dialog has
                // to be open before the change starts: that is where the QR code shows up.
                if (c.type === "whatsapp") {
                  setState(IDLE);
                  setWa({ vmId, connectionId: c.id });
                  setDialog({ kind: "whatsapp" });
                  return;
                }
                void change.start(() => orpc.channels.assign({ connectionId: c.id, vmId }), "Adding it to the agent…", { connectionId: c.id, channelType: c.type, kind: "assign" });
              }}
              onUnassign={() =>
                void change.start(() => orpc.channels.unassign({ connectionId: c.id }), "Removing it from the agent…", { connectionId: c.id, channelType: c.type, kind: "unassign" })
              }
              onReplace={() => (setState(IDLE), setDialog({ kind: "replace", connection: c }))}
              onRemove={() => setDialog({ kind: "remove", connection: c })}
              onApprove={(p) => approve(c, p)}
              onRelink={() => (setState(IDLE), setWa({ vmId: c.assignedVm?.vmId ?? null, connectionId: c.id }), setDialog({ kind: "whatsapp" }))}
            />
          ))}
        </div>
      )}

      <AgentsOverview agents={view.agents} />

      {tracking && tracking.status !== "awaiting_code" && (
        <div className="flex items-center gap-2 rounded-xl border border-line bg-surface px-4 py-3 text-[13.5px] text-ink-2" data-testid="channels-change-pending">
          <Loader2 className="h-4 w-4 animate-spin" />
          {state.note ?? "Sending the change to your firewall…"}
        </div>
      )}
      {state.error && !dialog && (
        <div className="flex items-start gap-2 rounded-xl border border-block-border bg-block-soft px-4 py-3 text-[13.5px] text-block-fg" data-testid="channels-change-error">
          <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="flex-1">{state.error}</div>
          <button className="text-[12.5px] underline" onClick={() => setState(IDLE)}>
            Dismiss
          </button>
        </div>
      )}

      <ChangeHistory recent={view.recent} />

      <TelegramDialog
        open={(dialog?.kind === "telegram" || (dialog?.kind === "replace" && dialog.connection.type === "telegram")) && !codeChange}
        replace={dialog?.kind === "replace"}
        state={state}
        agents={dialog?.kind === "telegram" ? freeFor("telegram") : []}
        defaultAgent={soleAgent}
        pairing={dialog?.kind === "telegram" ? pairingFor("telegram") : null}
        onClose={() => (pairing.end(), closingCancels(tracking?.status) ? void change.cancel().then(() => setDialog(null)) : (setDialog(null), setState(IDLE)))}
        onSubmit={({ botToken, label, vmId, start }) => {
          if (dialog?.kind === "replace") {
            const connectionId = dialog.connection.id;
            void change.start(() => orpc.channels.replaceSecret({ connectionId, botToken, label }), "Sending the token to your firewall…", { connectionId, channelType: "telegram", kind: "replace" });
          } else {
            if (vmId) pairing.arm(start);
            void change.start(() => orpc.channels.add({ type: "telegram", botToken, label, vmId }), "Sending the token to your firewall…", { channelType: "telegram", kind: "add" });
          }
        }}
      />
      <SlackDialog
        open={(dialog?.kind === "slack" || (dialog?.kind === "replace" && dialog.connection.type === "slack")) && !codeChange}
        replace={dialog?.kind === "replace"}
        state={state}
        agents={dialog?.kind === "slack" ? freeFor("slack") : []}
        defaultAgent={soleAgent}
        pairing={dialog?.kind === "slack" ? pairingFor("slack") : null}
        onClose={() => (pairing.end(), closingCancels(tracking?.status) ? void change.cancel().then(() => setDialog(null)) : (setDialog(null), setState(IDLE)))}
        onSubmit={({ botToken, appToken, label, vmId, start }) => {
          if (dialog?.kind === "replace") {
            const connectionId = dialog.connection.id;
            void change.start(() => orpc.channels.replaceSecret({ connectionId, botToken, appToken, label }), "Sending the tokens to your firewall…", { connectionId, channelType: "slack", kind: "replace" });
          } else {
            if (vmId) pairing.arm(start);
            void change.start(() => orpc.channels.add({ type: "slack", botToken, appToken, label, vmId }), "Sending the tokens to your firewall…", { channelType: "slack", kind: "add" });
          }
        }}
      />
      <WhatsappDialog
        // On its pairing step, it steps aside for the code dialog like the token dialogs do.
        open={dialog?.kind === "whatsapp" && !(codeChange && pairing.session?.type === "whatsapp")}
        state={state}
        login={waLogin}
        pairing={dialog?.kind === "whatsapp" ? pairingFor("whatsapp") : null}
        onShowCode={wa?.vmId ? () => void openInNewTab(() => orpc.vm.openAgentWhatsapp({ id: wa.vmId! }), "Couldn’t open the WhatsApp code") : undefined}
        agents={wa?.vmId ? [] : freeFor("whatsapp")}
        defaultAgent={soleAgent}
        onClose={() => {
          setWa(null);
          pairing.end();
          setWaNumber(null);
          if (closingCancels(tracking?.status)) void change.cancel();
          setDialog(null);
          setState(IDLE);
          void refresh();
        }}
        onStart={(personal, vmId) => {
          const target = vmId ?? wa?.vmId;
          if (!target) return;
          const connectionId = wa?.connectionId;
          setWa({ vmId: target, connectionId });
          void change.start(
            // A move keeps what the number was linked as, so `personal` only travels when the
            // person picked it in this dialog.
            () => orpc.channels.whatsappLogin({ vmId: target, connectionId, ...(connectionId ? {} : { personal }) }),
            "Asking the agent for a QR code…",
            { connectionId: connectionId ?? null, channelType: "whatsapp", kind: "whatsapp_login", vmId: target },
          );
        }}
      />
      <ConfirmCodeDialog change={codeChange} state={state} onSubmit={change.confirm} onCancel={() => void change.cancel()} />

      <AlertDialog open={dialog?.kind === "remove"} onOpenChange={(o) => !o && setDialog(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {dialog?.kind === "remove" ? nameOf(dialog.connection) : ""}?</AlertDialogTitle>
            <AlertDialogDescription>
              {dialog?.kind === "remove" && dialog.connection.state === "orphaned"
                ? "The firewall that kept its token no longer exists, so this only clears the card."
                : `${
                    dialog?.kind === "remove" && dialog.connection.assignedVm
                      ? `${dialog.connection.assignedVm.displayName || dialog.connection.assignedVm.name} stops answering on it, and `
                      : ""
                  }your firewall deletes the token. Everyone approved on this channel loses access.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (dialog?.kind !== "remove") return;
                const c = dialog.connection;
                setDialog(null);
                void change.start(() => orpc.channels.remove({ connectionId: c.id }), "Removing…", { connectionId: c.id, channelType: c.type, kind: "remove" });
              }}
              data-testid="connection-remove-confirm"
            >
              Remove channel
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function nameOf(c: ConnectionView): string {
  return c.label ? `${channelName(c.type)} ${c.label}` : channelName(c.type);
}

function ConnectionCard({
  connection: c,
  agents,
  canAct,
  canRemove,
  pairings,
  boxRead,
  onRetry,
  onAssign,
  onUnassign,
  onReplace,
  onRemove,
  onApprove,
  onRelink,
}: {
  connection: ConnectionView;
  agents: ConnectionsView["agents"];
  canAct: boolean;
  /** Removing an orphaned connection needs no firewall, so it is not gated on one being reachable. */
  canRemove: boolean;
  pairings: PendingPairingView[];
  /** Whether the box of the agent it is on has been read; null when there is no box to read. */
  boxRead: BoxRead | null;
  /** Ask that agent's box again. */
  onRetry: () => Promise<unknown>;
  onAssign: (vmId: string) => void;
  onUnassign: () => void;
  onReplace: () => void;
  onRemove: () => void;
  onApprove: (p: PendingPairingView) => void;
  onRelink: () => void;
}) {
  const Icon = ICON[c.type];
  const line = statusLine(c);
  const assigned = c.assignedVm;
  // Its token died with the firewall that held it: there is nothing to move, replace or approve
  // on, so the card offers the one thing that still means something.
  const orphaned = c.state === "orphaned";
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4 shadow-sm" data-testid={`connection-card-${c.type}`}>
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-brand-soft text-brand-ink">
          <Icon className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-ink">{channelName(c.type)}</span>
            {c.label ? <span className="truncate text-xs text-ink-2">{c.label}</span> : null}
          </div>
          <div className="mt-0.5 text-xs text-ink-2" data-testid={`connection-where-${c.type}`}>
            {orphaned ? (
              "The firewall that kept this token no longer exists"
            ) : assigned ? (
              <>
                On{" "}
                <Link href={`/dashboard/agents/${assigned.vmId}/channels`} className="font-medium text-ink underline">
                  {assigned.displayName || assigned.name}
                </Link>
                {assigned.status !== "running" ? ` · ${assigned.status}` : ""}
              </>
            ) : (
              "Not on any agent yet"
            )}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <StatusPill tone={line.tone} data-testid={`connection-status-${c.type}`}>
          {line.text}
        </StatusPill>
        {c.secretHint && c.type !== "whatsapp" ? (
          <span className="font-mono text-ink-2" title="Last characters of the token">
            token {c.secretHint}
          </span>
        ) : null}
        {c.mode === "placeholder" ? (
          <span className="inline-flex items-center gap-1 text-ink-2" title="Your firewall keeps the real token. The agent has only a stand-in.">
            <ShieldCheck className="h-3 w-3" /> proxy-held
          </span>
        ) : null}
      </div>

      {boxRead === "deferred" ? (
        <div className="flex items-center gap-2 text-[12.5px] text-ink-2" data-testid={`connection-box-loading-${c.type}`}>
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Reading the agent…
        </div>
      ) : boxRead === "unreachable" ? (
        // Its own agent only: the other cards carry on with whatever their boxes said.
        <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-ask" data-testid={`connection-box-unreachable-${c.type}`}>
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1">The agent didn’t answer, so ControlClaw couldn’t check who is waiting.</span>
          <RefreshButton onRefresh={onRetry} label="Try again" testId={`connection-box-retry-${c.type}`} />
        </div>
      ) : null}

      {pairings.length > 0 ? (
        <ul className="divide-y divide-line rounded-lg border border-line bg-bg-2 px-3" data-testid="connection-pairings" data-tour="connection-pairings">
          {pairings.map((p) => (
            <li key={p.senderId} className="flex items-center gap-2 py-2 text-[13px]">
              <UserCheck className="h-3.5 w-3.5 shrink-0 text-ink-2" />
              <span className="min-w-0 flex-1 truncate text-ink">
                {p.label ?? p.senderId}
                {p.label ? <span className="ml-1 font-mono text-xs text-ink-2">{p.senderId}</span> : null}
              </span>
              <span className="font-mono text-xs text-ink-2">{p.code}</span>
              <Button size="sm" disabled={!canAct} onClick={() => onApprove(p)} data-testid="connection-pairing-approve">
                Approve
              </Button>
            </li>
          ))}
        </ul>
      ) : null}

      {orphaned ? (
        <p className="text-[12.5px] text-ink-2" data-testid={`connection-orphaned-${c.type}`}>
          The firewall was the only place that kept this token, so the token went with it. Remove this card, then connect {channelName(c.type)} again:
          your current firewall keeps the new token.
        </p>
      ) : null}

      {orphaned ? null : (
      <label className="grid min-w-0 gap-1 text-xs text-ink-2">
        {c.type === "whatsapp" ? "Linked on" : "Answering on"}
        <NativeSelect
          className="h-9 w-full min-w-0 rounded-md border border-line bg-bg px-2 text-[13px] text-ink"
          value={assigned?.vmId ?? ""}
          disabled={!canAct}
          onChange={(e) => (e.target.value ? onAssign(e.target.value) : onUnassign())}
          data-testid={`connection-assign-${c.type}`}
        >
          <option value="">No agent: keep it in the organization</option>
          {assigned ? <option value={assigned.vmId}>{assigned.displayName || assigned.name}</option> : null}
          {agents
            .filter((a) => a.vmId !== assigned?.vmId)
            .map((a) => (
              <option key={a.vmId} value={a.vmId}>
                {a.displayName || a.name}
                {c.type === "whatsapp" ? " (needs a new QR scan)" : ""}
              </option>
            ))}
        </NativeSelect>
      </label>
      )}

      <div className="mt-auto flex gap-2 pt-1">
        {orphaned ? null : c.type === "whatsapp" ? (
          <Button size="sm" variant="outline" className="flex-1" disabled={!canAct || !assigned} onClick={onRelink} data-testid="connection-relink">
            Link again
          </Button>
        ) : (
          <Button size="sm" variant="outline" className="flex-1" disabled={!canAct} onClick={onReplace} data-testid={`connection-replace-${c.type}`}>
            Replace token
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          className={orphaned ? "flex-1" : undefined}
          disabled={orphaned ? !canRemove : !canAct}
          onClick={onRemove}
          title="Remove channel"
          aria-label="Remove channel"
          data-testid={`connection-remove-${c.type}`}
        >
          <Trash2 className="h-3.5 w-3.5" />
          {orphaned ? "Remove" : null}
        </Button>
      </div>
    </div>
  );
}

function AgentsOverview({ agents }: { agents: ConnectionsView["agents"] }) {
  return (
    <Sec
      title="Which agent answers where"
      sub="Each channel works with one agent at a time. When you move it, the old agent stops answering there."
      data-testid="connections-agents"
      data-tour="channels-agents"
    >
      <Card className="px-4 py-2">
      {agents.length === 0 ? (
        <div className="py-2 text-[13px] text-ink-2">No agents yet.</div>
      ) : (
        <ul className="divide-y divide-line">
          {agents.map((a) => (
            // Wraps on a phone: the channel chips drop under the agent's name instead of squeezing
            // it, and a chip never wraps inside itself.
            <li key={a.vmId} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2 text-[13.5px]">
              <span className="min-w-0 flex-1 basis-[8rem] truncate text-ink">{a.displayName || a.name}</span>
              <span className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-xs text-ink-2">
                {a.connections.length === 0
                  ? "web chat only"
                  : a.connections.map((c) => {
                      const Icon = ICON[c.type];
                      const text = `${channelName(c.type)}${c.label ? ` ${c.label}` : ""}`;
                      return (
                        <span key={c.id} className="inline-flex max-w-full items-center gap-1 whitespace-nowrap rounded-full bg-bg-2 px-2 py-0.5" title={text}>
                          <Icon className="h-3 w-3 shrink-0" />
                          <span className="truncate">{text}</span>
                        </span>
                      );
                    })}
              </span>
              <Link href={`/dashboard/agents/${a.vmId}/channels`} className="text-xs font-medium underline" data-testid="connections-agent-link">
                Agent settings
              </Link>
            </li>
          ))}
        </ul>
      )}
      </Card>
    </Sec>
  );
}
