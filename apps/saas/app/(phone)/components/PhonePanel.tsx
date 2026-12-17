"use client";
import { NativeSelect } from "@/components/ui/native-select";
import { WakeWordsField } from "@/app/(meetings)/components/WakeWordsField";
import { PHONE_WAKE_DEFAULT, type WakePolicy } from "@controlclaw/meetings";
import { useEffect, useState } from "react";
import { History, KeyRound, Pencil, Phone, Plus, RotateCw, SlidersHorizontal, Trash2, Unplug } from "lucide-react";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";
import { phoneSetupErrorMessage } from "@controlclaw/phone";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Card, Sec, StatusLine } from "@/app/(dashboard)/components/console-ui";
import { StatusPill } from "@/app/(dashboard)/components/StatusPill";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { useFirewallChange, type FirewallChangeLike } from "@/app/(channels)/components/useFirewallChange";
import { phoneStatusLine } from "../lib/phone.schema";
import {
  hint,
  label,
  LimitFields,
  select,
  SpeechFields,
  useSpeechPick,
  type Agent,
  type Assignment,
  type PhoneInput,
  type PhoneView as View,
  type Speech,
} from "./PhoneFields";
import { PhoneVoiceDialog } from "./PhoneVoiceSettings";

type Modal =
  | { kind: "account" }
  | { kind: "assign"; numberSid: string }
  | { kind: "callers" }
  | { kind: "limits" }
  | { kind: "wake" }
  | { kind: "voice" }
  | { kind: "disconnect" }
  | null;


/**
 * `/dashboard/integrations/phone`: the Twilio account and its numbers, as two lists. Every add and
 * edit opens a modal; the page itself only shows where things stand.
 *
 * One Twilio account per organization, and one assigned number per account: that is what the
 * firewall supports, so the account list has at most one row and the other numbers show as
 * available until the assigned one is released.
 */
export function PhonePanel({ initial, selectedVmId, live = true }: { initial: View; selectedVmId?: string; live?: boolean }) {
  const [data, setData] = useState(initial);
  // A link from an agent's page (`?vmId=`) preselects that agent in the assign modal.
  const [modal, setModal] = useState<Modal>(null);
  const refresh = async () => {
    setData(await orpc.phone.get({}));
  };
  const flow = useFirewallChange<FirewallChangeLike>({
    live,
    initial: initial.change,
    rpc: orpc.phone,
    onSettled: refresh,
    blank: (id) => ({
      id,
      summary: "Phone settings",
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
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => {
      void orpc.phone
        .get({})
        .then(setData)
        .catch(() => {});
    }, 5000);
    return () => clearInterval(timer);
  }, [live]);

  const s = data.summary;
  const a = s.assignment;
  const busy = flow.state.busy || !!flow.tracking;
  const hasAccount = !!s.accountSid;
  const run = (input: PhoneInput) => {
    setModal(null);
    return live ? flow.start(() => orpc.phone.change(input), "Waiting for your firewall…") : Promise.resolve();
  };
  const agentName = (vmId: string) => data.agents.find((v) => v.id === vmId)?.name ?? "Assigned agent";
  const line = phoneStatusLine(data);
  const canAssign = data.supported && !busy && !a && !s.cleanupPending && data.agents.length > 0;
  const assignedAgent = a ? data.agents.find((v) => v.id === a.vmId) : undefined;

  return (
    <div className="max-w-3xl" data-testid="phone-panel">
      <StatusLine tone={line.tone === "allow" ? "ok" : line.tone === "block" ? "err" : line.tone === "ask" ? "warn" : "neutral"} data-testid="phone-status">
        {line.text}
      </StatusLine>
      {!data.supported && (
        <StatusLine tone="warn" className="mt-3" data-testid="phone-unsupported">
          Phone needs a newer firewall. Start an agent and update its firewall first.
        </StatusLine>
      )}
      {data.needsToken && (
        <StatusLine tone="err" className="mt-3" data-testid="phone-needs-token">
          Your firewall was rebuilt and no longer has the Twilio token. Enter it again, then assign the number again.
        </StatusLine>
      )}

      <Sec
        title="Twilio account"
        sub="Your firewall stores the token. Your agent has only a placeholder."
        right={
          hasAccount ? null : (
            <Button size="sm" disabled={!data.supported || busy} onClick={() => setModal({ kind: "account" })} data-testid="phone-add-account">
              <Plus className="h-3.5 w-3.5" /> Add account
            </Button>
          )
        }
      >
        {hasAccount || data.needsToken ? (
          <Card className="divide-y divide-line" data-testid="phone-accounts">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 p-4">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-bg-2 text-ink-2">
                <KeyRound className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1 basis-[12rem]">
                <div className="truncate font-mono text-[13px] text-ink">{s.accountSid ?? "Token missing"}</div>
                <div className="text-[12.5px] text-ink-2">{s.accountType ? `${s.accountType} account` : "Twilio account"}</div>
              </div>
              <StatusPill className="text-xs" tone={data.needsToken ? "block" : s.status === "connected" ? "allow" : "muted"}>
                {data.needsToken ? "Token needed" : s.status === "connected" ? "Connected" : "Disconnected"}
              </StatusPill>
              <div className="flex w-full flex-wrap gap-2 sm:w-auto">
                <Button size="sm" variant="outline" disabled={!data.supported || busy} onClick={() => setModal({ kind: "account" })} data-testid="phone-replace-token">
                  <Pencil className="h-3.5 w-3.5" /> Replace token
                </Button>
                {hasAccount && (
                  <Button size="sm" variant="outline" disabled={!data.supported || flow.state.busy} onClick={() => setModal({ kind: "disconnect" })} data-testid="phone-remove-account">
                    <Trash2 className="h-3.5 w-3.5" /> Remove
                  </Button>
                )}
              </div>
            </div>
            {s.accountType === "Trial" && (
              <p className={`${hint} px-4 py-3`} data-testid="phone-trial-note">
                Trial accounts only call verified numbers and play a Twilio message first.{" "}
                <a className="underline" href="https://www.twilio.com/docs/usage/trials/try-out-voice" target="_blank" rel="noreferrer">
                  Trial guide
                </a>
              </p>
            )}
          </Card>
        ) : (
          <Card className="p-4">
            <p className="text-[13.5px] text-ink-2" data-testid="phone-accounts-empty">
              No Twilio account yet. Add your Account SID and Auth Token from the{" "}
              <a className="underline" href="https://console.twilio.com/" target="_blank" rel="noreferrer">
                Twilio console
              </a>
              . Twilio bills your account for calls.
            </p>
          </Card>
        )}
      </Sec>

      {hasAccount && !data.needsToken && (
        <Sec
          title="Phone numbers"
          sub="One number per Twilio account can go to an agent."
          right={
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void run({ action: "read" })} data-testid="phone-refresh-numbers">
              <RotateCw className="h-3.5 w-3.5" /> Refresh
            </Button>
          }
        >
          {s.cleanupPending && (
            <StatusLine tone="warn" data-testid="phone-cleanup-pending">
              Clearing the old voice routing in Twilio. Keep the firewall running: it retries on its own. You can also clear the voice webhook in Twilio.
            </StatusLine>
          )}
          {s.numbers.length === 0 && !a ? (
            <Card className="p-4">
              <p className="text-[13.5px] text-ink-2" data-testid="phone-numbers-empty">
                No voice numbers in this account. Buy one in Twilio, then press Refresh.
              </p>
            </Card>
          ) : (
            <Card className="divide-y divide-line" data-testid="phone-numbers">
              {/* The assigned number first, even when Twilio stopped listing it. */}
              {a ? (
                <AssignedRow
                  a={a}
                  agent={agentName(a.vmId)}
                  speech={speechLabel(a, data.speechProviders ?? [], assignedAgent)}
                  busy={busy}
                  onCallers={() => setModal({ kind: "callers" })}
                  onVoice={assignedAgent?.voiceEditSupported ? () => setModal({ kind: "voice" }) : undefined}
                  onLimits={() => setModal({ kind: "limits" })}
                  onWake={assignedAgent?.wakeSupported && a.speech ? () => setModal({ kind: "wake" }) : undefined}
                  onRetry={() => void run({ action: "push" })}
                  onHistory={() => void openInNewTab(() => orpc.phone.openHistory({ vmId: a.vmId }), "Couldn’t open the call history")}
                  onUnassign={() => void run({ action: "unassign" })}
                />
              ) : null}
              {s.numbers
                .filter((n) => n.sid !== a?.numberSid)
                .map((n) => (
                  <div key={n.sid} className="flex flex-wrap items-center gap-x-3 gap-y-2 p-4" data-testid="phone-number-row">
                    <NumberIcon />
                    <div className="min-w-0 flex-1 basis-[12rem]">
                      <div className="font-mono text-[13.5px] text-ink">{n.number}</div>
                      {n.blockedRouting ? (
                        <div className={hint}>Detach its Voice Application or SIP trunk in Twilio first.</div>
                      ) : null}
                    </div>
                    <StatusPill className="text-xs" tone={n.blockedRouting ? "block" : "muted"}>{n.blockedRouting ? "Routing in use" : "Not assigned"}</StatusPill>
                    <Button
                      size="sm"
                      disabled={!canAssign || n.blockedRouting}
                      onClick={() => setModal({ kind: "assign", numberSid: n.sid })}
                      data-testid="phone-assign"
                    >
                      Assign
                    </Button>
                  </div>
                ))}
            </Card>
          )}
          <p className={hint}>
            Assigning a number replaces its voice routing in Twilio. Unassigning clears it and doesn’t restore what was there before. SMS
            settings stay as they are.
          </p>
        </Sec>
      )}

      <p className={`${hint} mt-9`}>
        Classic calls take turns: you speak, pause, then the agent answers. Realtime calls let you interrupt. By default a call lasts at most
        five minutes, one call at a time. SMS isn’t supported.
      </p>

      {flow.state.error && (
        <StatusLine tone="err" className="mt-4" data-testid="phone-error">
          <span role="alert">{flow.state.error}</span>
        </StatusLine>
      )}
      {flow.state.note && (
        <p role="status" className="mt-4 text-sm text-ink-2">
          {flow.state.note}
        </p>
      )}
      {flow.tracking && flow.tracking.status !== "awaiting_code" && (
        <Button className="mt-3" size="sm" variant="outline" onClick={() => void flow.cancel()}>
          Cancel change
        </Button>
      )}

      <AccountDialog open={modal?.kind === "account"} replacing={hasAccount || data.needsToken} onClose={() => setModal(null)} onSubmit={run} />
      {modal?.kind === "assign" ? (
        <AssignDialog
          data={data}
          numberSid={modal.numberSid}
          selectedVmId={selectedVmId}
          onClose={() => setModal(null)}
          onSubmit={run}
        />
      ) : null}
      {modal?.kind === "callers" && a ? <CallersDialog a={a} onClose={() => setModal(null)} onSubmit={run} /> : null}
      {modal?.kind === "limits" && a ? <LimitsDialog a={a} onClose={() => setModal(null)} onSubmit={run} /> : null}
      {modal?.kind === "wake" && a ? <WakeDialog a={a} onClose={() => setModal(null)} onSubmit={run} /> : null}
      {modal?.kind === "voice" && a && assignedAgent ? (
        <PhoneVoiceDialog
          a={a}
          agent={assignedAgent}
          providers={data.speechProviders ?? []}
          realtimeSupported={!!s.realtimeSupported}
          onClose={() => setModal(null)}
          onSubmit={run}
        />
      ) : null}

      <AlertDialog open={modal?.kind === "disconnect"} onOpenChange={(o) => !o && setModal(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove the Twilio account?</AlertDialogTitle>
            <AlertDialogDescription>
              This unassigns the number, clears its voice routing and deletes the token from your firewall. No code is needed. Another
              organization can then use the account.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction onClick={() => void run({ action: "disconnect" })} data-testid="phone-remove-confirm">
              Remove account
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <ConfirmCodeDialog
        change={flow.tracking?.status === "awaiting_code" ? flow.tracking : null}
        state={flow.state}
        onSubmit={flow.confirm}
        onCancel={() => void flow.cancel()}
        sender="Your firewall"
      />
    </div>
  );
}

function NumberIcon() {
  return (
    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-bg-2 text-ink-2">
      <Phone className="h-4 w-4" />
    </div>
  );
}

function callersLabel(a: Pick<Assignment, "allowAll" | "allowFrom">) {
  if (a.allowAll) return "Anyone can call";
  if (!a.allowFrom.length) return "No one can call in";
  return a.allowFrom.length === 1 ? `1 caller: ${a.allowFrom[0]}` : `${a.allowFrom.length} callers`;
}

/** "Realtime voice · GPT-Live 1 · AI Gateway · included credit", or "Classic". */
function speechLabel(a: Assignment, providers: Speech[], agent: Agent | undefined) {
  if (!a.speech) return "Classic: speak, pause, then the agent answers";
  const sp = a.speech;
  const model = agent?.speechModels[sp.provider].find((c) => c.model === sp.model)?.name ?? sp.model;
  const provider = providers.find((p) => p.provider === sp.provider && p.credentialId === sp.credentialId)?.label ?? sp.provider;
  return `Realtime voice · ${model} · ${provider}. Classic if realtime fails`;
}

function AssignedRow({
  a,
  agent,
  speech,
  busy,
  onCallers,
  onVoice,
  onLimits,
  onWake,
  onRetry,
  onHistory,
  onUnassign,
}: {
  a: Assignment;
  agent: string;
  speech: string;
  busy: boolean;
  onCallers: () => void;
  /** Speech, wake words and limits in one dialog: only when the agent and firewall can change them in place. */
  onVoice?: () => void;
  onLimits: () => void;
  /** Only for an agent and firewall that take wake words, on a realtime assignment. */
  onWake?: () => void;
  onRetry: () => void;
  onHistory: () => void;
  onUnassign: () => void;
}) {
  const calls = a.maxConcurrentCalls ?? 1;
  return (
    <div className="space-y-3 p-4" data-testid="phone-assigned-row">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <NumberIcon />
        <div className="min-w-0 flex-1 basis-[12rem]">
          <div className="font-mono text-[13.5px] text-ink">{a.number}</div>
          <div className="truncate text-[12.5px] text-ink-2" title={agent}>
            {agent}
          </div>
        </div>
        <StatusPill className="text-xs" tone={a.status === "active" ? "allow" : a.status === "pending" ? "ask" : "block"} data-testid="phone-assignment-status">
          {a.status === "active" ? "Active" : a.status === "pending" ? "Setting up" : "Setup failed"}
        </StatusPill>
      </div>
      {a.status === "pending" && <p className={hint}>Installing the voice plugin on the agent, which can take a few minutes. Keep the agent running.</p>}
      {a.status === "setup_failed" && (
        <p role="alert" className="text-[13px] text-block">
          {phoneSetupErrorMessage(a.setupError)}
        </p>
      )}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-[12.5px] sm:gap-x-6">
        <dt className="text-ink-2">Speech</dt>
        <dd className="min-w-0 break-words text-ink">
          {speech}
        </dd>
        <dt className="text-ink-2">Limits</dt>
        <dd className="text-ink">
          {(a.maxDurationSeconds ?? 300) / 60} min per call · {calls} {calls === 1 ? "call" : "calls"} at once
        </dd>
        <dt className="text-ink-2">Callers</dt>
        <dd className="min-w-0 break-words text-ink">{callersLabel(a)}</dd>
        {a.speech && (
          <>
            <dt className="text-ink-2">Wake words</dt>
            <dd className="min-w-0 break-words text-ink">
              {a.wake?.enabled ? `Answers only when called ${a.wake.words.join(" or ")}` : "Off: answers every turn"}
            </dd>
          </>
        )}
      </dl>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={onCallers} data-testid="phone-edit-callers">
          <Pencil className="h-3.5 w-3.5" /> Edit callers
        </Button>
        {onVoice ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={onVoice} data-testid="phone-edit-voice">
            <SlidersHorizontal className="h-3.5 w-3.5" /> Voice settings
          </Button>
        ) : (
          <>
            <Button size="sm" variant="outline" disabled={busy} onClick={onLimits} data-testid="phone-edit-limits">
              <Pencil className="h-3.5 w-3.5" /> Edit limits
            </Button>
            {onWake && (
              <Button size="sm" variant="outline" disabled={busy} onClick={onWake} data-testid="phone-edit-wake">
                <Pencil className="h-3.5 w-3.5" /> Edit wake words
              </Button>
            )}
          </>
        )}
        <Button size="sm" variant="outline" disabled={busy} onClick={onRetry} data-testid="phone-retry">
          <RotateCw className="h-3.5 w-3.5" /> Retry setup
        </Button>
        <Button size="sm" variant="outline" onClick={onHistory} data-testid="phone-history">
          <History className="h-3.5 w-3.5" /> Call history
        </Button>
        <Button size="sm" variant="outline" onClick={onUnassign} data-testid="phone-unassign">
          <Unplug className="h-3.5 w-3.5" /> Unassign number
        </Button>
      </div>
      {!onVoice && (
        <p className={hint} data-testid="phone-voice-update">
          Update this agent and its firewall to change the voice here. Until then, unassign the number and assign it again to change the
          speech model.
        </p>
      )}
    </div>
  );
}

function AccountDialog({
  open,
  replacing,
  onClose,
  onSubmit,
}: {
  open: boolean;
  replacing: boolean;
  onClose: () => void;
  onSubmit: (input: PhoneInput) => void;
}) {
  const [sid, setSid] = useState("");
  const [token, setToken] = useState("");
  const close = () => {
    setSid("");
    setToken("");
    onClose();
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()}>
      <DialogContent className="sm:max-w-[460px]" data-testid="phone-account-dialog">
        <DialogHeader>
          <DialogTitle>{replacing ? "Replace the Twilio token" : "Add a Twilio account"}</DialogTitle>
          <DialogDescription>
            Both are on the{" "}
            <a className="underline" href="https://console.twilio.com/" target="_blank" rel="noreferrer">
              Twilio console
            </a>{" "}
            home page. Only your firewall receives the token.
          </DialogDescription>
        </DialogHeader>
        <form
          id="phone-account-form"
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            const input = { action: "connect" as const, accountSid: sid, authToken: token };
            setSid("");
            setToken("");
            onSubmit(input);
          }}
        >
          <label className={label}>
            <span>Account SID</span>
            <Input value={sid} onChange={(e) => setSid(e.target.value.trim())} autoComplete="off" required pattern="AC[0-9a-fA-F]{32}" placeholder="AC…" />
          </label>
          <label className={label}>
            <span>Auth Token</span>
            <Input
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value.trim())}
              autoComplete="new-password"
              required
              pattern="[0-9a-fA-F]{32}"
            />
          </label>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" form="phone-account-form" data-testid="phone-account-submit">
            {replacing ? "Replace token" : "Add account"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Who may call in. Shared by the assign and the callers modals. */
function CallerFields({
  callers,
  allowAll,
  setCallers,
  setAllowAll,
}: {
  callers: string;
  allowAll: boolean;
  setCallers: (v: string) => void;
  setAllowAll: (v: boolean) => void;
}) {
  return (
    <div className="space-y-2">
      <label className={label}>
        <span>Allowed callers</span>
        <Textarea
          value={callers}
          onChange={(e) => setCallers(e.target.value)}
          placeholder={"+14155550123\n+442079460123"}
          disabled={allowAll}
          rows={3}
        />
      </label>
      <label className="flex items-center gap-2 text-[13px] text-ink">
        <Checkbox checked={allowAll} onCheckedChange={(v) => setAllowAll(v === true)} data-testid="phone-allow-all" />
        Anyone can call
      </label>
      <p className={hint}>One number per line, with the country code. An empty list blocks every call. Adding callers needs a code.</p>
    </div>
  );
}

const parseCallers = (text: string) => text.split(/[\s,]+/).filter(Boolean);

function AssignDialog({
  data,
  numberSid: initialNumber,
  selectedVmId,
  onClose,
  onSubmit,
}: {
  data: View;
  numberSid: string;
  selectedVmId?: string;
  onClose: () => void;
  onSubmit: (input: PhoneInput) => void;
}) {
  const [numberSid, setNumberSid] = useState(initialNumber);
  const [vmId, setVmId] = useState(data.agents.some((v) => v.id === selectedVmId) ? selectedVmId! : data.agents.length === 1 ? data.agents[0].id : "");
  const [callers, setCallers] = useState("");
  const [allowAll, setAllowAll] = useState(false);
  const [minutes, setMinutes] = useState("5");
  const [concurrent, setConcurrent] = useState("1");
  const [realtime, setRealtime] = useState(false);
  const providers = data.speechProviders ?? [];
  const supportsRealtime = !!data.summary.realtimeSupported;
  const agent = data.agents.find((v) => v.id === vmId);
  const pick = useSpeechPick(providers, agent);
  const { chosen, model } = pick;
  const [wake, setWake] = useState<WakePolicy>(PHONE_WAKE_DEFAULT);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="flex max-h-[90vh] flex-col sm:max-w-[520px]" data-testid="phone-assign-dialog">
        <DialogHeader>
          <DialogTitle>Assign a number</DialogTitle>
          <DialogDescription>The agent answers calls to this number.</DialogDescription>
        </DialogHeader>
        <form
          id="phone-assign-form"
          className="-mx-6 min-h-0 flex-1 space-y-5 overflow-y-auto px-6"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit({
              action: "assign",
              numberSid,
              vmId,
              allowAll,
              allowFrom: parseCallers(callers),
              maxDurationSeconds: Number(minutes) * 60,
              maxConcurrentCalls: Number(concurrent),
              speech:
                realtime && chosen && model
                  ? { provider: chosen.provider, credentialId: chosen.credentialId, model, maxMinutes: 5 }
                  : null,
              ...(realtime && agent?.wakeSupported ? { wake } : {}),
            });
          }}
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className={label}>
              <span>Number</span>
              <NativeSelect className={select} value={numberSid} onChange={(e) => setNumberSid(e.target.value)} required>
                {data.summary.numbers.map((n) => (
                  <option key={n.sid} value={n.sid} disabled={n.blockedRouting}>
                    {n.number}
                  </option>
                ))}
              </NativeSelect>
            </label>
            <label className={`${label} min-w-0`}>
              <span>Agent</span>
              <NativeSelect className={select} value={vmId} onChange={(e) => setVmId(e.target.value)} required>
                <option value="">Choose an agent</option>
                {data.agents.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </NativeSelect>
            </label>
          </div>
          <CallerFields callers={callers} allowAll={allowAll} setCallers={setCallers} setAllowAll={setAllowAll} />
          <div className="space-y-2 border-t border-line pt-4">
            <label className="flex items-center gap-2 text-[13px] font-medium text-ink">
              <Checkbox checked={realtime} disabled={!supportsRealtime} onCheckedChange={(v) => setRealtime(v === true)} data-testid="phone-realtime" />
              Realtime voice
            </label>
            <p className={hint}>
              Talk naturally, no wake word. Audio goes to the speech provider you pick. On a call the agent can look things up. To act, it still
              asks on your private channel.
            </p>
            {!supportsRealtime && <p className={hint}>Update your firewall, then press Refresh, to turn on realtime voice.</p>}
            {realtime && <SpeechFields providers={providers} agent={agent} pick={pick} wake={wake} setWake={setWake} idPrefix="phone-assign" />}
          </div>
          <div className="border-t border-line pt-4">
            <LimitFields minutes={minutes} concurrent={concurrent} setMinutes={setMinutes} setConcurrent={setConcurrent} />
          </div>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="phone-assign-form"
            disabled={!data.supported || data.summary.cleanupPending || !data.agents.length || (realtime && !chosen)}
            data-testid="phone-assign-submit"
          >
            Assign
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CallersDialog({ a, onClose, onSubmit }: { a: Assignment; onClose: () => void; onSubmit: (input: PhoneInput) => void }) {
  const [callers, setCallers] = useState(a.allowFrom.join("\n"));
  const [allowAll, setAllowAll] = useState(a.allowAll);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-[460px]" data-testid="phone-callers-dialog">
        <DialogHeader>
          <DialogTitle>Who can call {a.number}</DialogTitle>
        </DialogHeader>
        <form
          id="phone-callers-form"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit({ action: "callers", allowAll, allowFrom: parseCallers(callers) });
          }}
        >
          <CallerFields callers={callers} allowAll={allowAll} setCallers={setCallers} setAllowAll={setAllowAll} />
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="phone-callers-form" data-testid="phone-callers-submit">
            Save callers
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function WakeDialog({ a, onClose, onSubmit }: { a: Assignment; onClose: () => void; onSubmit: (input: PhoneInput) => void }) {
  const [wake, setWake] = useState<WakePolicy>(a.wake ?? PHONE_WAKE_DEFAULT);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-[460px]" data-testid="phone-wake-dialog">
        <DialogHeader>
          <DialogTitle>Wake words for {a.number}</DialogTitle>
          <DialogDescription>No code needed: this changes how the agent answers, not who can call.</DialogDescription>
        </DialogHeader>
        <WakeWordsField value={wake} onChange={setWake} surface="call" id="phone-wake" />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => onSubmit({ action: "wake", wake })} data-testid="phone-wake-submit">
            Save wake words
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function LimitsDialog({ a, onClose, onSubmit }: { a: Assignment; onClose: () => void; onSubmit: (input: PhoneInput) => void }) {
  const [minutes, setMinutes] = useState(String((a.maxDurationSeconds ?? 300) / 60));
  const [concurrent, setConcurrent] = useState(String(a.maxConcurrentCalls ?? 1));
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-[460px]" data-testid="phone-limits-dialog">
        <DialogHeader>
          <DialogTitle>Call limits for {a.number}</DialogTitle>
        </DialogHeader>
        <form
          id="phone-limits-form"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit({ action: "limits", maxDurationSeconds: Number(minutes) * 60, maxConcurrentCalls: Number(concurrent) });
          }}
        >
          <LimitFields minutes={minutes} concurrent={concurrent} setMinutes={setMinutes} setConcurrent={setConcurrent} />
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="phone-limits-form" data-testid="phone-limits-submit">
            Save limits
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
