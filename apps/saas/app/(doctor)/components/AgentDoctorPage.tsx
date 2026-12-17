"use client";
import { NativeSelect } from "@/components/ui/native-select";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ExternalLink,
  Loader2,
  MessageSquare,
  ShieldCheck,
  Square,
  Stethoscope,
  Terminal,
} from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { FIREWALL_DOCTOR_PRESETS, withLiveModels, doctorNoCredential, type DoctorView, type FirewallDoctorPreset } from "../lib/doctor.schema";
import type { DoctorCli } from "@/lib/db/schema/doctor";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";
import { Disclosure, Sec, Stack, StatusLine } from "@/app/(dashboard)/components/console-ui";
import { StatusPill } from "@/app/(dashboard)/components/StatusPill";
import { AgentHealthCard, AgentHealthSection } from "@/app/(health)/components/AgentHealthCard";
import { OpenClawDoctorCard } from "./OpenClawDoctorCard";
import type { AgentHealthView } from "@/app/(health)/lib/health.schema";
import { OPEN_DOCTOR_FIREWALL } from "../lib/doctor-firewall-entry";
import { confirmDoctorCode } from "../lib/doctor-confirm";
import { askDoctorHref } from "@/app/(activity)/lib/derive";
import { cn } from "@/lib/utils";
import { DoctorPickers, useDoctorChoice } from "@controlclaw/console-ui/firewall/doctor";
import { DOCTOR_CLI_NAMES } from "@controlclaw/console-ui/lib/doctor-models";

const selectClass =
  "h-9 w-full min-w-0 rounded-md border border-line bg-surface px-3 text-sm text-ink";
export function DoctorPanel({
  view,
  busy = false,
  error,
  onStart,
  onChat,
  onStop,
  onTerminal,
  onStartOnFirewall,
  onHardReboot,
  embedded = false,
  repairStep,
  onLeaveRepair,
  captureAsked = false,
}: {
  view: DoctorView;
  /** The person chose "Also let an AI write the steps ControlClaw cannot read" under Save as template: the form starts a capture session. */
  captureAsked?: boolean;
  /**
   * The step of the agent's template a person asked Doctor to repair ("Let Doctor fix this step").
   * The form then starts a repair of that step and nothing else is typed.
   */
  repairStep?: string | null;
  /** Back to an ordinary repair of the agent. */
  onLeaveRepair?: () => void;
  /** Inside a disclosure row that already carries the title and state: no section heading. */
  embedded?: boolean;
  busy?: boolean;
  error?: string | null;
  onStart?: (input: {
    cli: DoctorCli;
    credentialId: string;
    model: string;
    preset?: FirewallDoctorPreset;
    step?: string;
    capture?: true;
  }) => Promise<void>;
  /** Firewall Doctor only: when the firewall does not answer, the way out is a hard reboot. */
  onHardReboot?: () => void;
  onChat?: () => void;
  onStop?: () => void;
  onTerminal?: () => void;
  onStartOnFirewall?: () => void;
}) {
  // The form starts on the best credential the organization has, until the person picks.
  const choice = useDoctorChoice(view.credentials);
  const [preset, setPreset] = useState<FirewallDoctorPreset | "">("");
  const onFirewall = view.target === "firewall";
  const { cli, credential, model: selectedModel } = choice;
  const session = view.session;
  const active = session?.state === "running" || session?.state === "proposed";
  // A repair of one template step: only while that step is the one that failed, and both boxes can do it.
  const noFailedStep = "No template step has failed on this agent.";
  const notTheFailedStep = "This isn’t the step that failed. Go back to the agent’s page and start from there.";
  const repair = !onFirewall && repairStep ? (view.templateRepair ?? { step: null, title: null, template: null, blocked: noFailedStep }) : null;
  const repairBlocked = repair ? (repair.blocked ?? (repair.step !== repairStep ? (repair.step ? notTheFailedStep : noFailedStep) : null)) : null;
  // A capture session: reads the agent and writes a template of it. Not together with a repair of a step.
  const capture = !onFirewall && captureAsked && !repair ? (view.templateCapture ?? { blocked: "Update your firewall first: its software cannot run a capture session yet." }) : null;
  const blocked =
    !view.canManage || !view.supported || !view.firewallOnline || !credential || !!repairBlocked || !!capture?.blocked;
  const sub = onFirewall
    ? "Doctor repairs the firewall itself: it reads the firewall’s logs, restarts its services, frees disk space or reruns its update."
    : `Doctor connects to ${view.name}, finds what broke and fixes it with you.`;
  const body = (
    <>
      {!view.supported && <Notice>{view.reason}</Notice>}
      {!view.firewallOnline && !onFirewall && (
        <Notice>
          Your firewall isn’t answering. Doctor runs there, so you can’t
          start or stop a repair until it’s back. Check it on the Firewall
          page. A running session still ends after two hours.
        </Notice>
      )}
      {!view.firewallOnline && onFirewall && (
        <StatusLine tone="warn">
          <span className="flex flex-wrap items-center gap-x-4 gap-y-2" data-testid="firewall-doctor-offline">
            <span className="min-w-0 flex-1 basis-64">
              The firewall’s software and internet connection aren’t
              answering, and Doctor needs both. Try a hard reboot first. If the
              firewall stays offline, rebuild it and restore it from your
              backup.
            </span>
            {onHardReboot && view.canManage ? (
              <Button variant="outline" size="sm" className="shrink-0" onClick={onHardReboot}>
                Hard reboot
              </Button>
            ) : null}
          </span>
        </StatusLine>
      )}
      {!view.credentials.length && view.gatewayNeedsUpdate && <Notice>{doctorNoCredential(view)}</Notice>}
      {!view.credentials.length && !view.gatewayNeedsUpdate && (
        <Notice>
          Doctor needs an AI provider. Connect a ChatGPT subscription, add an
          Anthropic, OpenAI or AI Gateway key, or activate included AI tokens in{" "}
          <Link href="/settings/model-providers" className="underline">
            Model providers
          </Link>
          . ChatGPT subscriptions work with Codex and Pi.
        </Notice>
      )}
      {error && (
        <StatusLine tone="err">
          <span role="alert">{error}</span>
        </StatusLine>
      )}
      {!active && (
        <form
          className="space-y-4 rounded-[14px] border border-line bg-surface p-5"
          data-testid="doctor-repair-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (credential && onStart)
              await onStart({
                cli,
                credentialId: credential.id,
                model: selectedModel,
                ...(onFirewall && preset ? { preset } : {}),
                ...(repair && repairStep ? { step: repairStep } : {}),
                ...(capture ? { capture: true as const } : {}),
              });
          }}
        >
          {repair ? (
            <div className="rounded-[10px] border border-line bg-bg-2 p-4" data-testid="doctor-template-repair">
              <h3 className="text-[14px] font-semibold text-ink [overflow-wrap:anywhere]">
                Repair the step “{repair.title ?? repairStep}”{repair.template ? ` of the template ${repair.template}` : ""}
              </h3>
              {repairBlocked ? (
                <p className="mt-1.5 text-[13px] leading-6 text-ink" role="alert" data-testid="doctor-template-repair-blocked">
                  {repairBlocked}
                </p>
              ) : (
                <p className="mt-1.5 max-w-[72ch] text-[13px] leading-6 text-ink-2">
                  Doctor starts on this step once you confirm the code. Like any Doctor session, it has root access to this agent, here for up to one hour. It edits a copy of the
                  step’s script and runs the step again. The fix stays on this agent. When the session ends, your firewall shows what changed, and you can send it to ControlClaw
                  as a proposed update to the template.
                </p>
              )}
              {onLeaveRepair ? (
                <button type="button" onClick={onLeaveRepair} className="mt-2 text-[13px] font-medium text-ink underline underline-offset-[3px]" data-testid="doctor-template-repair-leave">
                  Repair the whole agent instead
                </button>
              ) : null}
            </div>
          ) : null}
          {capture ? (
            <div className="rounded-[10px] border border-line bg-bg-2 p-4" data-testid="doctor-template-capture">
              <h3 className="text-[14px] font-semibold text-ink">Let an AI write the steps ControlClaw can’t read</h3>
              {capture.blocked ? (
                <p className="mt-1.5 text-[13px] leading-6 text-ink" role="alert" data-testid="doctor-template-capture-blocked">
                  {capture.blocked}
                </p>
              ) : (
                <div className="mt-1.5 max-w-[72ch] space-y-1.5 text-[13px] leading-6 text-ink-2">
                  <p>
                    A coding agent on your firewall reads {view.name} <span className="font-medium text-ink">with root access</span> for up to one hour, like any Doctor session. It writes a
                    template of what it finds: a tool installed by hand, a plugin with settings, a skill outside the workspace. Its instructions say to change nothing and copy no secret. Nothing enforces
                    that: it is an instruction to a model.
                  </p>
                  <p>
                    <span className="font-medium text-ink">Your AI provider receives what it reads.</span> Nothing comes to ControlClaw until you press Send on the firewall’s page, where
                    you read every file first. ControlClaw then adds its own steps and opens the draft in the template editor. Nothing is saved until you save it.
                  </p>
                </div>
              )}
              {onLeaveRepair ? (
                <button type="button" onClick={onLeaveRepair} className="mt-2 text-[13px] font-medium text-ink underline underline-offset-[3px]" data-testid="doctor-template-capture-leave">
                  Repair the agent instead
                </button>
              ) : null}
            </div>
          ) : null}
          <h3 className="m-0 text-[14px] font-semibold text-ink">Repair with</h3>
          <div className="grid items-end gap-3 sm:grid-cols-[repeat(3,minmax(0,1fr))_auto]">
            <DoctorPickers choice={choice} labelClassName="space-y-1.5 text-[12.5px] text-ink-2" selectClassName="h-9" />
            <Button disabled={busy || blocked || !selectedModel.trim()} type="submit" data-testid="doctor-start">
              {busy && <Loader2 size={16} className="animate-spin" />}
              {capture ? "Start the capture session" : repair ? "Start repair of this step" : "Start a repair"}
            </Button>
          </div>
          {onFirewall && (
            <label className="block space-y-2 text-sm text-ink">
              Problem
              <NativeSelect
                aria-label="Problem"
                className={selectClass}
                value={preset}
                onChange={(e) => setPreset(e.target.value as FirewallDoctorPreset | "")}
                data-testid="firewall-doctor-preset"
              >
                <option value="">I’ll describe it in the chat</option>
                {Object.entries(FIREWALL_DOCTOR_PRESETS).map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </NativeSelect>
            </label>
          )}
          <p className="text-[13px] text-ink-2">
            {onFirewall && preset
              ? "Doctor starts on this problem as soon as you confirm. This works even when the firewall’s own pages don’t load."
              : capture
                ? "Once you confirm access, open the chat to follow the session and read the draft when it ends. You don’t need to type anything."
                : repair
                ? "Once you confirm access, open the chat to follow the repair. You don’t need to describe the problem."
                : "Once you confirm access, open the chat and describe the problem to Doctor."}
          </p>
          <div>
            <p className="max-w-[72ch] text-xs leading-5 text-ink-2">
              {credential?.provider === "openai_codex"
                ? "Uses your ChatGPT subscription allowance and its limits."
                : "Uses the selected provider’s API pricing or your included token allowance."}{" "}
              The session ends after {repair || capture ? "one hour" : "two hours"} or when you stop it.
            </p>
          </div>
        </form>
      )}
      {session && (
        <section
          className="min-w-0 overflow-hidden rounded-[14px] border border-line bg-surface"
          aria-label="Repair session"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
            <div className="min-w-0">
              <h3 className="text-[14px] font-semibold text-ink">
                {DOCTOR_CLI_NAMES[session.cli]}{" "}
                <span className="ml-2 font-mono text-xs font-normal text-ink-2">
                  {session.state === "proposed"
                    ? session.sentVia
                      ? "Waiting for your code"
                      : "Requesting confirmation"
                    : session.state}
                </span>
              </h3>
              <p className="mt-1 break-all font-mono text-xs text-ink-2">
                {session.model}
              </p>
            </div>
            {active && view.canManage && (
              <div className="flex flex-wrap gap-2">
                {session.state === "running" && onTerminal && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={onTerminal}
                  >
                    <Terminal size={14} />
                    Open terminal
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={onStop}
                >
                  <Square size={13} />
                  Stop
                </Button>
              </div>
            )}
          </div>
          <div className="space-y-4 p-5">
            <p className="text-sm leading-6 text-ink-2">
              {session.state === "proposed" ? "Confirm access, then open the chat to describe the problem." : "The chat runs on your firewall and opens only in an enrolled browser. Members can read it."}
            </p>
            <Button variant="outline" disabled={busy || !view.firewallOnline} onClick={onChat}>Open chat</Button>
            {session.endReason && <Notice>{session.endReason}</Notice>}
          </div>
        </section>
      )}
      <FirewallDoctorEntry view={view} busy={busy} onOpen={onStartOnFirewall} onChat={session ? onChat : undefined} />
      <div className="flex gap-3 px-1 text-[12.5px] leading-6 text-ink-2" data-testid="doctor-trust-note">
        <ShieldCheck className="mt-1 h-4 w-4 shrink-0 text-ink-2" />
        {onFirewall ? (
          <p className="m-0">
            Doctor runs on the firewall with a fixed set of repair commands. It
            can’t open a shell, edit files or read the firewall’s keys. You
            confirm each new session with a code, or with your recovery key when
            no agent can send one. The firewall keeps the chat, encrypted, for
            seven days.
          </p>
        ) : (
          <p className="m-0">
            Doctor can read and change every file on this agent, as root. You
            confirm each new session with a code. Your firewall keeps the chat,
            encrypted, for seven days. Open it in an enrolled browser to
            describe the problem, follow the repair or delete the transcript.
          </p>
        )}
      </div>
    </>
  );
  if (embedded)
    return (
      <Stack data-testid="agent-doctor">
        <p className="m-0 max-w-[72ch] text-[12.5px] text-ink-2">{sub}</p>
        {body}
      </Stack>
    );
  // Same frame as the other tabs on the agent page (Channels, Model): a section heading with its
  // status on the right, then cards.
  return (
    <Sec
      id="doctor"
      icon={Stethoscope}
      title="Doctor"
      sub={sub}
      right={
        <StatusPill tone={view.firewallOnline ? "allow" : "ask"} className="text-xs" data-testid="doctor-firewall-status">
          {view.firewallOnline ? "Firewall online" : "Firewall not answering"}
        </StatusPill>
      }
      data-testid="agent-doctor"
    >
      {body}
    </Sec>
  );
}
/**
 * "Doctor on your firewall": the way to Doctor's own page on the firewall, where a repair is started
 * and its chat read without the console in between. It opens with this agent (or the firewall)
 * selected. Links from the agent box and the firewall's Logs page land here with
 * `?open=doctor-firewall` when they could not go straight through, so the entry is pointed out and
 * a press shows why.
 */
function FirewallDoctorEntry({ view, busy, onOpen, onChat }: { view: DoctorView; busy: boolean; onOpen?: () => void; onChat?: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pointed, setPointed] = useState(false);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("open") !== OPEN_DOCTOR_FIREWALL) return;
    // After the first paint, so the scroll lands on the laid-out entry.
    const frame = requestAnimationFrame(() => {
      setPointed(true);
      ref.current?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  const onFirewall = view.target === "firewall";
  const reason = !view.startOnFirewall
    ? "Update your firewall to open Doctor there. The Firewall page has the Update button."
    : !view.firewallOnline
      ? "Your firewall isn’t answering, so its Doctor page can’t open."
      : !view.canManage
        ? "Only owners and admins can start Doctor. Members can read the repair chat."
        : null;
  return (
    <div
      ref={ref}
      className={cn("flex flex-wrap items-center gap-x-4 gap-y-3 rounded-[14px] border border-line bg-surface p-4", pointed && "ring-2 ring-brand")}
      data-testid="doctor-on-firewall"
    >
      <div className="min-w-0 flex-1 basis-64">
        <h3 className="m-0 text-[14px] font-semibold text-ink">Doctor on your firewall</h3>
        <p className="m-0 mt-1 text-[13px] leading-6 text-ink-2">
          {onFirewall
            ? "Opens Doctor’s own page on your firewall, where you start a repair and read the chat."
            : "Opens Doctor’s own page on your firewall, where you start a repair and read the chat. It works even when this agent’s management service is down."}
        </p>
        {reason ? <p className="m-0 mt-1 text-xs leading-5 text-ink-2">{reason}</p> : pointed ? <p className="m-0 mt-1 text-xs leading-5 text-ink-2">Press Open to go to your firewall from here.</p> : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {onChat ? (
          <Button variant="outline" size="sm" disabled={busy || !view.firewallOnline} onClick={onChat} data-testid="doctor-firewall-chat">
            <MessageSquare size={14} />
            Open the repair chat on your firewall
          </Button>
        ) : null}
        <Button size="sm" disabled={busy || !!reason || !onOpen} onClick={onOpen} data-testid="doctor-start-on-firewall">
          <ExternalLink size={14} />
          Open
        </Button>
      </div>
    </div>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return <StatusLine tone="warn">{children}</StatusLine>;
}

export function AgentDoctorPage({
  initial,
  onHardReboot,
  embedded,
  onViewChange,
}: {
  initial: DoctorView;
  onHardReboot?: () => void;
  embedded?: boolean;
  /** Each fresh view, so a collapsed row around this panel can show the current state. */
  onViewChange?: (view: DoctorView) => void;
}) {
  const [view, setView] = useState(initial);
  const onViewChangeRef = useRef(onViewChange);
  useEffect(() => {
    onViewChangeRef.current = onViewChange;
  }, [onViewChange]);
  useEffect(() => {
    onViewChangeRef.current?.(view);
  }, [view]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The agents' own model lists, once; until then the view's cached or fallback lists.
  const [liveModels, setLiveModels] = useState<Awaited<ReturnType<typeof orpc.doctor.models>>["credentials"] | null>(null);
  useEffect(() => {
    let active = true;
    orpc.doctor.models({ vmId: initial.vmId }).then((r) => active && setLiveModels(r.credentials), () => undefined);
    return () => {
      active = false;
    };
  }, [initial.vmId]);
  const refresh = useCallback(async () => {
    const next = await orpc.doctor.get({ vmId: initial.vmId });
    setView(next);
  }, [initial.vmId]);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        await refresh();
      } catch {
        if (!stopped) setError("Couldn’t refresh the repair status. Trying again…");
      }
      if (!stopped) timer = setTimeout(poll, 2000);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [refresh]);
  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "The request failed. Try again.");
      throw e;
    } finally {
      setBusy(false);
    }
  }
  const session = view.session;
  // "Let Doctor fix this step" on the template card lands here with the step in the address.
  const [repairStep, setRepairStep] = useState<string | null>(null);
  useEffect(() => {
    const step = new URLSearchParams(window.location.search).get("repair");
    if (step && /^[a-z0-9][a-z0-9-]{0,62}(\/[a-z0-9][a-z0-9-]{0,62})?$/.test(step)) setRepairStep(step);
    // "Also let an AI write the steps ControlClaw cannot read", from Save as template on the Template card.
    if (new URLSearchParams(window.location.search).get("capture") === "1") setCaptureAsked(true);
    // An old "Ask Doctor" link from a finding's page (`?finding=<id>#doctor`): Doctor on a finding now
    // starts from the finding's own page, in its dialog.
    const id = new URLSearchParams(window.location.search).get("finding");
    if (id && /^[A-Za-z0-9_-]{1,64}$/.test(id)) window.location.replace(askDoctorHref(id));
  }, []);
  const [captureAsked, setCaptureAsked] = useState(false);
  const leaveRepair = () => {
    setRepairStep(null);
    setCaptureAsked(false);
    const url = new URL(window.location.href);
    url.searchParams.delete("repair");
    url.searchParams.delete("capture");
    window.history.replaceState(null, "", url);
  };
  const templateRepair = session?.kind === "template-repair";
  return (
    <>
      <DoctorPanel
        view={withLiveModels(view, liveModels)}
        repairStep={view.target === "firewall" ? null : repairStep}
        captureAsked={view.target !== "firewall" && captureAsked}
        onLeaveRepair={leaveRepair}
        embedded={embedded}
        busy={busy}
        error={error}
        onStart={(input) =>
          act(() => orpc.doctor.start({ vmId: initial.vmId, ...input })).catch(
            () => undefined,
          )
        }
        onChat={() => void openInNewTab(() => orpc.doctor.chat({ sessionId: session!.id }), "Couldn’t open Doctor chat")}
        onHardReboot={onHardReboot}
        onStartOnFirewall={() => void openInNewTab(() => orpc.doctor.startOnFirewall({ vmId: initial.vmId }), "Couldn’t open Doctor on your firewall", setError)}
        onTerminal={() =>
          void openInNewTab(
            () => orpc.doctor.terminal({ sessionId: session!.id }),
            "Couldn’t open Doctor terminal",
          )
        }
        onStop={() =>
          void act(() => orpc.doctor.stop({ sessionId: session!.id })).catch(
            () => undefined,
          )
        }
      />
      <ConfirmCodeDialog
        change={
          session?.state === "proposed" && session.sentVia && view.canManage
            ? {
                id: session.id,
                summary: session.summary,
                sentVia: session.sentVia,
                expiresAt: session.expiresAt,
                attemptsLeft: session.attemptsLeft,
              }
            : null
        }
        state={{ busy, error: null, note: null }}
        sender="Your firewall"
        warning={view.target === "firewall" ? "This allows Doctor to restart the firewall’s services, free disk space and rerun its update for up to two hours." : session?.kind === "template-capture" ? "This allows a coding agent to read the agent with root access, for up to one hour, to write a template from it." : session?.kind === "finding" ? "This allows Doctor to look into a finding on the agent, with root access to the agent, for up to one hour." : templateRepair ? "This allows Doctor to repair this step of the template on the agent, with root access to the agent, for up to one hour." : "This allows Doctor to repair the agent with root access for up to two hours."}
        onCancel={() =>
          void act(() => orpc.doctor.stop({ sessionId: session!.id })).catch(
            () => undefined,
          )
        }
        onSubmit={async (code, onApplying) => {
          await confirmDoctorCode(session!, code, (next) => setView((old) => ({ ...old, session: next })));
          onApplying();
          await refresh();
        }}
      />
    </>
  );
}

/** The Doctor tab: the health check on top (docs/features/health-check.md), then Doctor. */
export function AgentDoctorTab({ health, ...props }: { vmId: string; name: string; canManage: boolean; live: boolean; initial?: DoctorView; /** Demo pages only: the status rows, instead of reading them. */ health?: AgentHealthView }) {
  return (
    <>
      {props.live ? <AgentHealthCard vmId={props.vmId} /> : health ? <AgentHealthSection view={health} /> : null}
      {props.live ? <OpenClawDoctorCard vmId={props.vmId} canManage={props.canManage} /> : null}
      <DoctorTabBody {...props} />
    </>
  );
}

function DoctorTabBody({ vmId, name, canManage, live, initial }: { vmId: string; name: string; canManage: boolean; live: boolean; initial?: DoctorView }) {
  const [view, setView] = useState<DoctorView | null>(initial ?? null);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!live) return;
    let active = true;
    void orpc.doctor.get({ vmId }).then(next => { if (active) setView(next); }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [vmId, live]);
  if (!live) return <DoctorPanel view={initial ?? { vmId, name, canManage, supported: true, reason: null, firewallOnline: true, credentials: [{ id: "included", label: "Included AI tokens", provider: "controlclaw_included", clis: ["claude", "codex", "pi"], models: [{ id: "anthropic/claude-haiku-4.5", name: "Claude Haiku 4.5" }] }], session: null }} />;
  if (error || !view)
    return (
      <Sec id="doctor" icon={Stethoscope} title="Doctor" data-testid="agent-doctor">
        {error ? <Notice>Couldn’t load Doctor. Reload this page to try again.</Notice> : <p className="text-sm text-ink-2">Loading Doctor…</p>}
      </Sec>
    );
  return <AgentDoctorPage key={vmId} initial={view} />;
}

/** The one-line state on the collapsed Doctor row of the Firewall page. */
export function firewallDoctorMeta(view: DoctorView | null, failed = false): string {
  const lead = "Repair the firewall with a coding agent";
  if (failed) return `Could not load · ${lead.toLowerCase()}`;
  if (!view) return lead;
  const state =
    view.session?.state === "running"
      ? "Repair running"
      : view.session?.state === "proposed"
        ? "Waiting for your code"
        : !view.firewallOnline
          ? "Firewall offline"
          : !view.supported
            ? "Needs a firewall update"
            : "Available";
  return `${state} · ${lead.toLowerCase()}`;
}

function sessionActive(view: DoctorView | null) {
  return view?.session?.state === "running" || view?.session?.state === "proposed";
}

/**
 * Firewall Doctor on the Firewall page (docs/plans/doctor-rescue.md, Phase 2): the same panel, with
 * the firewall itself as the target, in a collapsed row before Support access. It opens by itself
 * for `#doctor` (the Disclosure follows the hash) and when a repair is waiting for its code or
 * running, so nothing in progress is hidden. When the firewall does not answer, the panel points
 * at the hard reboot the page already offers.
 *
 * `live={false}` (the demo page) renders `initial` as is and calls nothing.
 */
export function FirewallDoctorSection({
  firewallId,
  onHardReboot,
  initial = null,
  live = true,
  className,
}: {
  firewallId: string;
  onHardReboot?: () => void;
  initial?: DoctorView | null;
  live?: boolean;
  className?: string;
}) {
  const [view, setView] = useState<DoctorView | null>(initial);
  const [error, setError] = useState(false);
  const [open, setOpen] = useState(sessionActive(initial));
  useEffect(() => {
    if (!live) return;
    let active = true;
    void orpc.doctor
      .get({ vmId: firewallId })
      .then((next) => {
        if (!active) return;
        setView(next);
        if (sessionActive(next)) setOpen(true);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, [firewallId, live]);
  return (
    <Disclosure
      id="doctor"
      title="Doctor"
      meta={firewallDoctorMeta(view, error && !view)}
      open={open}
      onOpenChange={setOpen}
      className={className}
      data-testid="firewall-doctor"
    >
      {view && !live ? (
        <DoctorPanel view={view} embedded onHardReboot={onHardReboot} />
      ) : view ? (
        <AgentDoctorPage key={firewallId} initial={view} embedded onHardReboot={onHardReboot} onViewChange={setView} />
      ) : error ? (
        <Notice>Couldn’t load Doctor. Reload this page to try again.</Notice>
      ) : (
        <p className="m-0 text-sm text-ink-2">Loading Doctor…</p>
      )}
    </Disclosure>
  );
}
