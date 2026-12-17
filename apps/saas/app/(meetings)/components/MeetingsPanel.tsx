"use client";
import { NativeSelect } from "@/components/ui/native-select";
import { useEffect, useState } from "react";
import { Loader2, MicOff } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DEFAULT_AUTO_JOIN, DEFAULT_MEETING_POLICY, DEFAULT_SPEECH_POLICY, MEETING_WAKE_DEFAULT, type AutoJoinPolicy, type SpeechPolicy, type MeetingMode, type WakePolicy } from "@controlclaw/meetings";
import { WakeWordsField } from "./WakeWordsField";
import { CONSULT_MODEL_MAIN } from "@controlclaw/meetings/consult-model";
import { Switch } from "@/components/ui/switch";
import { Card, Segmented, StatusLine } from "@/app/(dashboard)/components/console-ui";
import { cn } from "@/lib/utils";
import { defaultSpeechModel } from "../lib/speech";
import { meetingsChangeNeedsCode, meetingsSaveBar } from "../lib/meetings-code";
import { SpeechModelSelect } from "./SpeechModelSelect";
import { MeetingInstructions } from "./MeetingInstructions";
import type { MeetingsView } from "../lib/meetings.server";
import { ConfirmCodeDialog, type CodeChange, type CodeSubmit } from "@/app/(channels)/components/ChannelDialogs";
import { CodeConfirmError, CONFIRM_ANSWER_TIMEOUT_MS, type CodeDialogPhase } from "@/app/(channels)/lib/code-dialog";

const POLL_CONFIRM_MS = 1500;

/** What the person is editing: the saved policy, as the form holds it. */
type Form = {
  enabled: boolean;
  mode: MeetingMode;
  speech: SpeechPolicy | null;
  wake: WakePolicy;
  auto: AutoJoinPolicy;
  followUp: boolean;
  always: boolean;
  reminders: boolean;
  fullAgent: boolean;
  present: boolean;
  /** "" is the default: unset, so it follows the agent's fast model (docs/plans/meeting-model.md). */
  consultModel: string;
  /** The meeting instructions: a change waiting for its code, else the agent's (console-v3 unit 11). */
  instructions: string;
};

/** `read`: the agent's instructions as last read, kept when one refresh could not read them. */
function formOf(view: MeetingsView, read = view.instructions.current): Form {
  const d = view.desired;
  const saved = d.consultModel;
  const choices = view.consultModel.choices;
  return {
    enabled: d.enabled,
    mode: d.defaultMode,
    speech: d.speech,
    wake: d.wake ?? MEETING_WAKE_DEFAULT,
    auto: d.autoJoin ?? DEFAULT_AUTO_JOIN,
    followUp: d.followUp?.enabled ?? false,
    always: d.always === true,
    reminders: d.reminders !== false,
    fullAgent: d.fullAgent?.enabled === true,
    present: d.present === true,
    // A saved model the agent no longer lists shows as the default, which is what it runs on.
    consultModel: saved && (saved === CONSULT_MODEL_MAIN || !choices || choices.some((c) => c.ref === saved)) ? saved : "",
    instructions: view.instructions.pending ?? read?.text ?? "",
  };
}

const selectClass = "h-10 w-full min-w-0 rounded-md border border-line bg-bg px-3 text-sm text-ink disabled:opacity-70";

/**
 * An agent's meeting settings (Console v3): one on/off card, then Voice, What people in the call can
 * ask, Joining and After the meeting, the voice and joining automatically in dialogs, and a save bar
 * that says when the change needs a code.
 *
 * `live={false}` (demos): no polling and no calls; the panel shows the state it was given.
 * `demoCode` (demos): the code dialog's starting phase and typed digits.
 */
export function MeetingsPanel({
  initial,
  live = true,
  demoCode,
}: {
  initial: MeetingsView;
  live?: boolean;
  demoCode?: { phase?: CodeDialogPhase; code?: string };
}) {
  const [view, setView] = useState(initial);
  const [form, setForm] = useState(() => formOf(initial));
  // The saved settings the form started from. A poll that brings other saved settings (another
  // admin's save, a model list that changed) moves an untouched form along with it; an edited form
  // keeps the person's changes, and the save bar stays.
  const [base, setBase] = useState(() => formOf(initial));
  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((f) => ({ ...f, [key]: value }));
  const { enabled, mode, speech, wake, auto, followUp, always, reminders, fullAgent, present, consultModel } = form;
  const [dialog, setDialog] = useState<"voice" | "auto" | null>(null);
  // What the open dialog started from, so Cancel puts it back.
  const [before, setBefore] = useState<Form | null>(null);
  const [how, setHow] = useState(false);
  const consultChoices = view.consultModel.choices;
  const [busy, setBusy] = useState(false);
  // What is sent: a source this agent does not have is off, and Bidi needs a speech provider.
  const autoJoin: AutoJoinPolicy = {
    ...auto,
    enabled: enabled && auto.enabled,
    mode: speech ? auto.mode : "transcript",
    email: auto.email && !!view.autoJoin.mailbox,
    calendar: view.autoJoin.calendar ? auto.calendar : "off",
  };
  const noSource = autoJoin.enabled && !autoJoin.email && autoJoin.calendar === "off";
  // Whether a name is needed, and which (D4); agents without the setting still need "ControlClaw".
  const wakeOn = !view.wakeSupported || wake.enabled;
  const wakeNames = (view.wakeSupported ? wake.words : MEETING_WAKE_DEFAULT.words).map(w => `“${w}”`).join(" or ");
  // gpt-live is billed for the whole connected call.
  const choice = speech ? view.speechModels[speech.provider].find(c => c.model === speech.model) : undefined;
  const liveVoice = choice?.family === "live";
  // Wake mode on GPT-Live with local listening: connected only while someone talks to the agent (D6/D7).
  const listensLocally = liveVoice && view.localWake && wakeOn;
  // GPT-Live with the wake word off: connected for the whole meeting (meet-always-listening.md).
  // The choice and the reminders switch need an updated agent and firewall (`speech_always`).
  const listeningChoice = liveVoice && view.wakeSupported && view.alwaysSupported;
  const alwaysListening = listeningChoice && !wake.enabled && always;
  // Full agent (docs/plans/meeting-full-agent.md): the GPT-Live voice hands requests to a full run.
  const fullAgentChoice = listeningChoice && view.fullAgentSupported;
  const fullAgentOn = enabled && fullAgentChoice && fullAgent;
  // Presenting (docs/plans/meeting-present.md): GPT-Live voices, both sides updated.
  const presentChoice = listeningChoice && view.presentSupported;
  const policy = {
    ...DEFAULT_MEETING_POLICY,
    platforms: ["google-meet"] as ["google-meet"],
    enabled,
    defaultMode: mode,
    speech,
    // Sent only when the agent and its firewall take it: older parsers refuse the key.
    ...(view.wakeSupported ? { wake } : {}),
    ...(view.autoJoin.supported ? { autoJoin } : {}),
    ...(view.followUpSupported ? { followUp: { enabled: followUp } } : {}),
    ...(view.alwaysSupported ? { always: alwaysListening, reminders } : {}),
    // GPT-Live only.
    ...(view.fullAgentSupported ? { fullAgent: { enabled: fullAgentOn } } : {}),
    // Presenting needs the GPT-Live voice in the meeting (it asks the agent to present).
    ...(view.presentSupported ? { present: enabled && presentChoice && present } : {}),
    ...(view.consultModel.supported && consultModel ? { consultModel } : {}),
  };
  // The agent's instructions as last read: a refresh that could not read them (a slow answer, a
  // restart) keeps the last ones instead of emptying the form.
  const [lastRead, setLastRead] = useState(initial.instructions.current);
  if (view.instructions.current && JSON.stringify(view.instructions.current) !== JSON.stringify(lastRead)) setLastRead(view.instructions.current);
  const read = view.instructions.current ?? (view.vm.running ? lastRead : null);
  const instructionsView = { ...view.instructions, current: read };
  // The version of the instructions an edit started from: the agent refuses the edit if they changed since.
  const [editedFrom, setEditedFrom] = useState<string | null>(null);
  // "Changed outside the console": saving the same text confirms it.
  const [confirmOutside, setConfirmOutside] = useState(false);
  const dirty = JSON.stringify(form) !== JSON.stringify(base) || confirmOutside;
  const saved = formOf(view, read);
  // New instructions are sent when they differ from the agent's, or to confirm them.
  const instructionsChanged = view.instructions.supported && !!read && !read.waiting && (form.instructions !== read.text || confirmOutside);
  // The instructions last sent: when their change ends without writing them (a wrong or expired code,
  // Cancel, the agent refused), the console drops them, and the form keeps them as an edit to save again.
  const [sentInstructions, setSentInstructions] = useState<string | null>(null);
  if (JSON.stringify(saved) !== JSON.stringify(base) && !dirty) {
    // Adjusting state while rendering, as React documents for a prop that changed: no extra pass.
    setBase(saved);
    setEditedFrom(null);
    setConfirmOutside(false);
    const unsent = sentInstructions !== null && view.instructions.pending === null && view.state !== "applied" && sentInstructions !== saved.instructions;
    setForm(unsent ? { ...saved, instructions: sentInstructions } : saved);
  }
  if (sentInstructions !== null && view.instructions.pending === null && !["queued", "awaiting_code"].includes(view.state)) setSentInstructions(null);
  const needsCode = meetingsChangeNeedsCode(view.applied, policy) || instructionsChanged;
  const saveBar = meetingsSaveBar(view.state, dirty, busy, needsCode);
  const [error, setError] = useState("");
  // Bumped to close the code dialog after a change that failed under it (nothing left to cancel).
  const [dialogKey, setDialogKey] = useState(0);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => {
      void orpc.meetings
        .get({ vmId: initial.vm.id })
        .then(setView)
        .catch(() => setError("Couldn’t load the latest meeting settings. Reload the page to try again."));
    }, 4000);
    return () => clearInterval(timer);
  }, [initial.vm.id, live]);
  const change = async (action: "save" | "cancel" | "retry") => {
    setBusy(true);
    setError("");
    try {
      const instructions = action === "save" && instructionsChanged ? { text: form.instructions, version: editedFrom ?? read!.version } : undefined;
      const next = await orpc.meetings.change({ vmId: view.vm.id, action, ...(action === "save" ? { policy, ...(instructions ? { instructions } : {}) } : {}) });
      if (instructions) setSentInstructions(instructions.text);
      if (action === "save") {
        setEditedFrom(null);
        setConfirmOutside(false);
      }
      setView(next);
      // What was sent is what is saved now; the form follows it, so nothing reads as unsaved.
      if (action === "save") {
        setBase(formOf(next));
        setForm(formOf(next));
      }
    } catch {
      setError(
        "Couldn’t change meeting settings. Check that the agent and firewall are running, then try again.",
      );
    } finally {
      setBusy(false);
    }
  };
  /**
   * The code dialog's Confirm: send the code, then follow the change until the firewall answers.
   * Resolves when it applied; rejects with what to tell the person otherwise (`final` when there is
   * nothing left to retry in the dialog).
   */
  const confirm: CodeSubmit = async (code, onApplying) => {
    if (!live) return;
    let next: MeetingsView;
    try {
      next = await orpc.meetings.change({ vmId: view.vm.id, action: "confirm", code });
    } catch (e) {
      console.error("meetings confirm failed", e);
      throw new CodeConfirmError("Couldn’t send the code. Check that the agent and firewall are running.");
    }
    setView(next);
    const started = Date.now();
    while (next.state === "queued") {
      if (Date.now() - started > CONFIRM_ANSWER_TIMEOUT_MS)
        throw new CodeConfirmError("Your firewall hasn’t answered yet. Check that it is running, then try again.");
      await new Promise((r) => setTimeout(r, POLL_CONFIRM_MS));
      try {
        next = await orpc.meetings.get({ vmId: view.vm.id });
      } catch (e) {
        console.error("meetings refresh failed", e);
        continue;
      }
      setView(next);
    }
    if (next.state === "awaiting_code")
      throw new CodeConfirmError(
        next.confirmationRejected ? "That code is wrong. Check the message and try again." : "The code wasn’t accepted. Try again.",
      );
    if (next.state === "expired") throw new CodeConfirmError("The code expired or ran out of tries. Save the settings again for a new code.", true);
    if (["failed", "conflict", "cancelled"].includes(next.state))
      throw new CodeConfirmError("The change didn’t go through. Close this and press Apply again.", true);
    onApplying();
  };
  const codeChange: CodeChange | null =
    view.canManage && view.state === "awaiting_code"
      ? {
          summary: view.code?.summary ?? "Enable guest Google Meet from your enrolled browser",
          sentVia: view.sentVia,
          expiresAt: view.code?.expiresAt ?? null,
          attemptsLeft: view.code?.attemptsLeft ?? null,
        }
      : null;
  const pending = ["queued", "awaiting_code"].includes(view.state);
  const locked = !view.canManage || !view.vm.supported || busy || pending;
  const groupLocked = locked || !enabled;
  const openDialog = (which: "voice" | "auto", from: Form = form) => {
    setBefore(from);
    setDialog(which);
  };
  const closeDialog = (keep: boolean) => {
    if (!keep && before) setForm(before);
    setBefore(null);
    setDialog(null);
  };
  const stateText =
    view.state === "applied"
      ? "Applied to agent"
      : view.state === "queued"
        ? "Waiting for firewall…"
        : view.state === "awaiting_code"
          ? "Waiting for confirmation"
          : view.state === "disabled"
            ? "Disabled"
            : view.state === "out_of_sync"
              ? "Approved settings refreshed. Save to request your changes."
              : "Settings need attention";
  const provider = speech ? view.speechProviders.find((p) => p.credentialId === speech.credentialId) : undefined;
  const voiceLine = speech
    ? [provider?.label.split(" · ")[0] ?? speech.provider, choice?.name ?? speech.model, choice?.price, `${speech.maxMinutes} min limit`].filter(Boolean).join(" · ")
    : "None · transcript only";
  const calendarLine = { off: null, invited: "calendar invites", all: "every Meet event" }[autoJoin.calendar];
  const sources = [autoJoin.email ? "email invites" : null, calendarLine].filter(Boolean).join(" + ") || "no source chosen";
  const autoLine = sources[0].toUpperCase() + sources.slice(1);
  return (
    <div className="grid gap-[22px]" data-testid="meetings-settings">
      {!view.vm.supported && (
        <StatusLine tone="warn">Meetings need a secured agent of size Standard or larger. Upgrade this agent to turn meetings on.</StatusLine>
      )}
      <Card className="flex items-center gap-4 px-5 py-4" data-testid="meetings-master">
        <div className="min-w-0 flex-1">
          <div className="text-[14.5px] font-semibold text-ink">{enabled ? "Meetings are on" : "Meetings are off"}</div>
          <p className="mt-0.5 text-[12.5px] text-ink-2">
            {!enabled
              ? "The agent won’t join any call."
              : "It joins Google Meet as a guest; the host may need to admit it. An agent with your organization’s Google account can join signed in: set that up under Meeting controls."}
          </p>
          <p className="mt-1 text-[12.5px] text-ink-3" role="status" data-testid="meetings-state">
            {stateText}
          </p>
        </div>
        <Switch aria-label="Meetings" checked={enabled} disabled={locked} onCheckedChange={(v) => set("enabled", v)} data-testid="meetings-enabled" />
      </Card>
      {["failed", "conflict"].includes(view.state) && !view.instructions.failure && (
        <StatusLine tone="err">
          <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="min-w-0 flex-1 basis-60">The last change didn’t reach the agent.</span>
            <Button variant="outline" size="sm" disabled={busy || !view.canManage} onClick={() => void change("retry")}>
              Apply again
            </Button>
          </span>
        </StatusLine>
      )}

      <div className={cn("grid gap-[22px] transition-opacity", !enabled && "opacity-50")} aria-disabled={!enabled}>
        <Group title="Voice">
          <Row
            title="Default mode"
            hint={!speech ? "Listens and transcribes only. Bidi needs a voice: choose one under Voice." : mode === "bidi" ? "People can talk to the agent." : "Listens and transcribes only."}
          >
            <Segmented
              size="sm"
              value={speech ? mode : "transcript"}
              disabled={groupLocked}
              // Bidi is a conversation: without a voice there is nothing to talk with.
              onChange={(v) => speech && set("mode", v)}
              options={[
                { value: "transcript", label: "Transcript" },
                { value: "bidi", label: "Bidi" },
              ]}
              data-testid="meetings-mode"
            />
          </Row>
          <Row title="Voice" hint={voiceLine}>
            <Button variant="outline" size="sm" disabled={groupLocked} onClick={() => openDialog("voice")} data-testid="meetings-voice-change">
              Change
            </Button>
          </Row>
          {listeningChoice && (
            <Row
              title="Listening"
              hint={
                wake.enabled
                  ? listensLocally
                    ? `Waits for its name, listening on its own box at no cost; billed only while called (${choice?.callPrice ?? "billed per connected minute"}). A short tone plays when it starts and stops listening.`
                    : "Speaks only after a request that starts with one of its names."
                  : always
                    ? `Hears the whole call and decides when it is being talked to. Billed for every minute (${choice?.callPrice ?? "billed per connected minute"}), up to the call limit of ${speech?.maxMinutes ?? 30} minutes.`
                    : "Choose one. Until then GPT-Live stays connected for the whole meeting and answers when addressed, without the newer always-listening rules."
              }
            >
              <Segmented
                size="sm"
                value={wake.enabled ? "wake" : always ? "always" : ("legacy" as const)}
                disabled={groupLocked}
                onChange={(v) => setForm((f) => ({ ...f, wake: { ...f.wake, enabled: v === "wake" }, always: v === "always" }))}
                options={[
                  { value: "wake", label: "Wake word" },
                  { value: "always", label: "Always · beta" },
                ]}
                data-testid="listening-choice"
              />
            </Row>
          )}
          {speech && view.wakeSupported && (
            <Row title="Answers to" sub={<WakeWordsField value={wake} onChange={(v) => set("wake", v)} disabled={groupLocked} surface="meeting" namesOnly={listeningChoice} />} />
          )}
        </Group>

        <Group title="What people in the call can ask">
          {listeningChoice ? (
            <>
              {fullAgentChoice && (
                <Row
                  title="Actions"
                  hint={fullAgent ? "Anything it can do, in calls you send it to." : "Looks things up. Anything else waits for your approval in Requests."}
                  sub={
                    fullAgent ? (
                      <p className="rounded-lg bg-ask-soft px-3 py-2 text-[12.5px] leading-snug text-ask-fg" data-testid="meeting-power-warning">
                        Anyone in a meeting the agent joins can ask it to do anything it can do. Names in a meeting can be faked. Everyone in the meeting
                        also hears what it found. Only meetings sent from the console (Meeting controls) and events on the agent’s own Google calendar get
                        it; other invites and calendar events stay Read only. Firewall rules and confirmation codes still apply, and turning it on needs a
                        confirmation code.
                      </p>
                    ) : null
                  }
                >
                  <Segmented
                    size="sm"
                    value={fullAgent ? "full" : "read"}
                    disabled={groupLocked}
                    onChange={(v) => set("fullAgent", v === "full")}
                    options={[
                      { value: "read", label: "Read only" },
                      { value: "full", label: "Full agent" },
                    ]}
                    data-testid="meeting-power-choice"
                  />
                </Row>
              )}
              {!fullAgentChoice && <Row title="Actions" hint="Looks things up. Anything else waits for your approval in Requests." />}
              <Row
                title="Set reminders for you"
                hint={
                  reminders
                    ? "Anyone in the meeting can ask. The reminder goes to your direct chat with the agent, never a group. Up to three per meeting."
                    : "A request for a reminder waits for your approval, like any other request to act."
                }
              >
                <Switch aria-label="People in a meeting can set reminders for you" checked={reminders} disabled={groupLocked} onCheckedChange={(v) => set("reminders", v)} />
              </Row>
              {presentChoice && (
                <Row
                  title="Present its screen"
                  hint={
                    present
                      ? "When someone asks, it presents its browser. Everyone sees it, including sites it is signed in to; saved website logins stay on the firewall. Turning this on needs a confirmation code."
                      : "Never shares its screen."
                  }
                >
                  <Switch aria-label="Let the agent present its screen in meetings" checked={present} disabled={groupLocked} onCheckedChange={(v) => set("present", v)} data-testid="meeting-present" />
                </Row>
              )}
            </>
          ) : (
            <Row
              title="Actions"
              hint={`Read only. Ask for actions in your approved private channel.${speech && !liveVoice ? " Full agent, reminders and screen sharing need GPT-Live." : ""}`}
            />
          )}
        </Group>

        <Group title="Joining">
          <Row title="Who can send it" hint="Owners and admins, from enrolled browsers: they paste a link in Meeting controls.">
            <span className="text-[12.5px] text-ink-3">Fixed</span>
          </Row>
          <Row
            title="Join automatically"
            hint={
              !view.autoJoin.supported
                ? "Update this agent and your firewall to use this."
                : autoJoin.enabled
                  ? `${autoLine} · up to ${auto.maxPerDay} a day · ${autoJoin.mode === "bidi" ? "Bidi" : "Transcript"}`
                  : "Only joins when someone sends it."
            }
            sub={noSource ? <p className="text-[13px] text-ask-fg">Choose email invites or a calendar option, or the agent won’t join anything.</p> : null}
            data-testid="meetings-auto-join"
          >
            {view.autoJoin.supported ? (
              <span className="flex items-center gap-2.5">
                {autoJoin.enabled && (
                  <Button variant="ghost" size="sm" disabled={groupLocked} onClick={() => openDialog("auto")} data-testid="meetings-auto-edit">
                    Edit
                  </Button>
                )}
                <Switch
                  aria-label="Join meetings from invites and the calendar"
                  checked={enabled && auto.enabled}
                  disabled={groupLocked}
                  onCheckedChange={(v) => {
                    const from = form;
                    set("auto", { ...auto, enabled: v });
                    if (v) openDialog("auto", from);
                  }}
                />
              </span>
            ) : null}
          </Row>
        </Group>

        <Group title="After the meeting">
          {view.followUpSupported ? (
            <Row
              title="Follow instructions"
              hint={
                followUp
                  ? "When the notes are saved, the agent follows your meeting instructions: upload the notes somewhere, or message you a summary. Each meeting uses one run of its model."
                  : "Only saves notes and action items."
              }
              sub={
                view.instructions.supported && (followUp || form.instructions.trim()) ? (
                  <MeetingInstructions
                    view={instructionsView}
                    value={form.instructions}
                    onChange={(text, version) => {
                      set("instructions", text);
                      setEditedFrom((v) => v ?? version);
                    }}
                    confirming={confirmOutside}
                    onConfirm={() => setConfirmOutside(true)}
                    locked={groupLocked}
                    waitingForCode={pending}
                  />
                ) : followUp ? (
                  <p className="text-[12.5px] text-ink-3">
                    {view.instructions.agentUpdated
                      ? "The agent keeps the instructions. Update your firewall to change them here."
                      : "The agent keeps the instructions, not the console. Write them on its Meetings page, under Meeting controls."}{" "}
                    What people ask in a meeting waits for your approval unless they allow it.
                  </p>
                ) : null
              }
              data-testid="meetings-follow-up"
            >
              <Switch aria-label="Act on meetings after they end" checked={followUp} disabled={groupLocked} onCheckedChange={(v) => set("followUp", v)} />
            </Row>
          ) : (
            <Row title="Follow instructions" hint="Only saves notes and action items. Update this agent and your firewall to have it act on them." />
          )}
        </Group>
      </div>

      <div>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12.5px] text-ink-2">
          <MicOff className="h-3.5 w-3.5 shrink-0" />
          <span>Camera off · notes stay on the agent’s encrypted disk.</span>
          <button type="button" className="font-medium text-ink underline underline-offset-2" onClick={() => setHow((h) => !h)} aria-expanded={how} data-testid="meetings-how">
            {how ? "Hide details" : "How it works"}
          </button>
        </div>
        {how && (
          <div className="mt-3 grid gap-2 rounded-[10px] bg-bg-2 p-4 text-[13px] leading-relaxed text-ink-2" data-testid="meetings-how-body">
            <p>
              Transcript keeps the microphone off and needs captions.{" "}
              {!view.wakeSupported && liveVoice
                ? "In Bidi, GPT-Live listens to the whole meeting and answers when someone addresses it, by name or clearly."
                : wakeOn
                  ? `In Bidi, start a request with ${wakeNames} to address the agent.`
                  : "In Bidi, the agent answers when someone addresses it."}{" "}
              {listensLocally
                ? `The agent listens for its names on its own box, at no cost. It connects GPT-Live only when called (${choice?.callPrice ?? "billed per connected minute"}), answers one request, then disconnects. `
                : alwaysListening
                  ? "GPT-Live stays connected for the whole meeting and is billed for every connected minute, silence included. "
                  : liveVoice
                    ? "GPT-Live is billed for every connected minute, silence included. "
                    : ""}
              {fullAgentOn
                ? "In meetings sent from the console, the agent does what people ask with all its tools. In other meetings it only reads and looks things up."
                : listeningChoice
                  ? `In a meeting the agent only reads and looks things up. ${reminders ? "A participant can ask it to set a reminder for you; anything else" : "Anything"} someone asks it to do waits for your approval.`
                  : "Meeting tools are read-only; ask for actions in your approved private channel."}{" "}
              Meeting chat is unavailable.
            </p>
            <p>
              Transcripts and notes stay on the agent’s encrypted disk until you delete them. Your configured model writes the notes and action items. The
              console receives settings and setup status
              {view.followUpSupported ? ", and one short sentence for each request from a meeting that waits for your approval" : ""}. Calls let bounded,
              uninspected Google media through your firewall; Stop and the kill switch revoke it.
            </p>
          </div>
        )}
      </div>

      {error && (
        <p role="alert" className="text-sm text-block-fg">
          {error}
        </p>
      )}

      {view.canManage && saveBar && (
        <div
          className="sticky bottom-3 z-10 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-surface px-4 py-3 shadow-card"
          data-testid="meetings-save-bar"
        >
          <span className="flex min-w-0 flex-1 basis-56 items-center gap-2 text-[13px] text-ink-2">
            {saveBar.spinning ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" /> : null}
            {saveBar.text}
          </span>
          {saveBar.canSave && (
            <>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => {
                  setBase(saved);
                  setForm(saved);
                  setEditedFrom(null);
                  setConfirmOutside(false);
                }} data-testid="meetings-discard">
                Discard
              </Button>
              <Button size="sm" disabled={locked || noSource} onClick={() => void change("save")} data-testid="meetings-save">
                Save
              </Button>
            </>
          )}
        </div>
      )}

      <Dialog open={dialog === "voice"} onOpenChange={(o) => !o && closeDialog(false)}>
        <DialogContent className="sm:max-w-[520px]" data-testid="meetings-voice-dialog">
          <DialogHeader>
            <DialogTitle>Voice</DialogTitle>
            <DialogDescription>What the agent uses to hear and speak in Bidi meetings.</DialogDescription>
          </DialogHeader>
          <div className="grid gap-4">
            <label className="grid content-start gap-2 text-sm text-ink-2">
              Provider
              <NativeSelect
                aria-label="Speech provider"
                value={speech?.credentialId ?? ""}
                disabled={locked}
                onChange={e => {
                  const selected = view.speechProviders.find(p => p.credentialId === e.target.value);
                  if (!selected) { setForm(f => ({ ...f, speech: null, mode: "transcript" })); return; }
                  set("speech", {...DEFAULT_SPEECH_POLICY,provider:selected.provider,credentialId:selected.credentialId,model:defaultSpeechModel(view.speechModels[selected.provider]) ?? DEFAULT_SPEECH_POLICY.model});
                }}
                className={selectClass}
              >
                <option value="">No voice · transcript only</option>
                {view.speechProviders.map(p => <option key={p.credentialId} value={p.credentialId}>{p.label}</option>)}
              </NativeSelect>
              <span className="text-xs text-ink-3">
                Use AI Gateway if you can. ChatGPT/Codex works only when an owner chooses it and approves the sign-in. Add providers in AI models.
              </span>
            </label>
            {speech && <>
              <SpeechModelSelect
                value={speech.model}
                choices={speechChoicesWithSaved(view.speechModels[speech.provider], speech.model)}
                disabled={locked}
                legacy={!view.speechFamilies.length && speech.provider !== "codex"}
                onChange={model => set("speech", {...speech, model})}
              />
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="grid content-start gap-2 text-sm text-ink-2">Call limit
                  <NativeSelect aria-label="Call limit" value={speech.maxMinutes} disabled={locked} onChange={e => set("speech", {...speech,maxMinutes:Number(e.target.value)})} className={selectClass}>
                    {[5,15,30,60].map(n => <option key={n} value={n}>{n} minutes</option>)}
                  </NativeSelect>
                  <span className="text-xs text-ink-3">
                    {alwaysListening
                      ? "After five minutes with nobody speaking, the voice disconnects. It reconnects when someone speaks."
                      : "Voice also stops after five minutes without speech."}{" "}
                    Charges count toward your chosen provider’s limits.
                  </span>
                </label>
                {view.consultModel.supported && (
                  <label className="grid content-start gap-2 text-sm text-ink-2" data-testid="meeting-model">Model for meetings
                    <NativeSelect aria-label="Model for meetings" value={consultModel} disabled={locked} onChange={e => set("consultModel", e.target.value)} className={selectClass}>
                      <option value="">{consultChoices?.[0] ? `Default: ${consultChoices[0].name}` : consultChoices ? "Default: the agent’s main model" : "Default"}</option>
                      {consultChoices?.map(c => <option key={c.ref} value={c.ref}>{c.name}</option>)}
                      {!consultChoices && consultModel && consultModel !== CONSULT_MODEL_MAIN && <option value={consultModel}>{consultModel}</option>}
                      <option value={CONSULT_MODEL_MAIN}>Same as the agent’s main model</option>
                    </NativeSelect>
                    <span className="text-xs text-ink-3">
                      What it uses to look things up while it talks. A fast model answers in a few seconds; the main model can take half a minute. Full agent tasks always use the main model.
                      {consultChoices === null
                        ? " ControlClaw couldn’t read the agent’s models, so for now you can choose only the default or the main model."
                        : consultChoices.length === 0 && " None of this agent’s providers has a fast model, so the default is the main model."}
                    </span>
                  </label>
                )}
              </div>
            </>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => closeDialog(false)}>
              Cancel
            </Button>
            <Button onClick={() => closeDialog(true)} data-testid="meetings-voice-done">
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog === "auto"} onOpenChange={(o) => !o && closeDialog(false)}>
        <DialogContent className="sm:max-w-[540px]" data-testid="meetings-auto-dialog">
          <DialogHeader>
            <DialogTitle>Join automatically</DialogTitle>
            <DialogDescription>
              Joins at the start time and leaves 15 minutes after the scheduled end. Upcoming meetings are listed in Meeting controls, where you can cancel one.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4">
            <div className="grid content-start gap-2 text-sm text-ink-2">
              <span>Email invites</span>
              <label className="flex items-start gap-3 text-ink">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--color-primary)]"
                  checked={autoJoin.email}
                  onChange={(e) => set("auto", { ...auto, email: e.target.checked })}
                  disabled={locked || !view.autoJoin.mailbox}
                />
                <span className="min-w-0 break-words">
                  {view.autoJoin.mailbox ? `Invites sent to ${view.autoJoin.mailbox}` : "Invites sent to the agent’s address"}
                </span>
              </label>
              <span className="text-xs text-ink-3">
                {view.autoJoin.mailbox
                  ? "Only from the senders allowed in Email rules. Google Meet links only."
                  : "This agent has no email address yet. Add one in Integrations."}
              </span>
            </div>
            <label className="grid content-start gap-2 text-sm text-ink-2">
              Google Calendar
              <NativeSelect
                aria-label="Google Calendar"
                value={autoJoin.calendar}
                onChange={(e) => set("auto", { ...auto, calendar: e.target.value as AutoJoinPolicy["calendar"] })}
                disabled={locked || !view.autoJoin.calendar}
                className={selectClass}
              >
                <option value="off">Off</option>
                <option value="invited">Events that invite the agent</option>
                <option value="all">Every event with a Meet link</option>
              </NativeSelect>
              <span className="min-w-0 break-words text-xs text-ink-3">
                {view.autoJoin.calendar
                  ? `The calendar of ${view.autoJoin.calendar}. The organizer must be that account or an allowed sender.`
                  : "Connect a Google account with Calendar and give it to this agent first."}
              </span>
            </label>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="grid content-start gap-2 text-sm text-ink-2">
                Mode
                <NativeSelect
                  aria-label="Mode when joining automatically"
                  value={autoJoin.mode}
                  onChange={(e) => set("auto", { ...auto, mode: e.target.value as MeetingMode })}
                  disabled={locked}
                  className={selectClass}
                >
                  <option value="transcript">Transcript</option>
                  <option value="bidi" disabled={!speech}>Bidi · realtime conversation</option>
                </NativeSelect>
              </label>
              <label className="grid content-start gap-2 text-sm text-ink-2">
                Most joins in a day
                <NativeSelect
                  aria-label="Most joins in a day"
                  value={auto.maxPerDay}
                  onChange={(e) => set("auto", { ...auto, maxPerDay: Number(e.target.value) })}
                  disabled={locked}
                  className={selectClass}
                >
                  {[...new Set([1, 2, 3, 5, 8, 10, 15, 20, auto.maxPerDay])].sort((a, b) => a - b).map((n) => <option key={n} value={n}>{n}</option>)}
                </NativeSelect>
                <span className="text-xs text-ink-3">One meeting at a time. A meeting that overlaps another is skipped.</span>
              </label>
            </div>
            {noSource && <p className="text-sm text-ask-fg">Choose email invites or a calendar option, or the agent won’t join anything.</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => closeDialog(false)}>
              Cancel
            </Button>
            <Button disabled={noSource} onClick={() => closeDialog(true)} data-testid="meetings-auto-done">
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmCodeDialog
        key={dialogKey}
        change={codeChange}
        state={{ busy, error: null, note: null }}
        sender="Your firewall"
        onSubmit={confirm}
        onCancel={() => {
          if (view.state === "awaiting_code" && live) void change("cancel");
          else setDialogKey((k) => k + 1);
        }}
        initialPhase={demoCode?.phase}
        initialCode={demoCode?.code}
      />
    </div>
  );
}

/** One group of settings: a small heading and a card of rows. */
function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h4 className="mb-2 ml-0.5 text-[12px] font-semibold tracking-[0.04em] text-ink-3 uppercase">{title}</h4>
      <Card className="divide-y divide-line">{children}</Card>
    </section>
  );
}

/** One setting: its name and current value on the left, the control on the right, details under both. */
function Row({
  title,
  hint,
  children,
  sub,
  "data-testid": testId,
}: {
  title: string;
  hint?: React.ReactNode;
  children?: React.ReactNode;
  sub?: React.ReactNode;
  "data-testid"?: string;
}) {
  return (
    // Wrapping, not a two-column grid: on a phone a wide control (two segments) moves under the
    // text instead of squeezing it into a column a few words wide; a switch stays beside it.
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-5 py-3.5" data-testid={testId}>
      <div className="min-w-0 flex-1 basis-[13rem]">
        <div className="text-[13.5px] font-medium text-ink">{title}</div>
        {hint ? <p className="mt-0.5 text-[12.5px] leading-snug text-ink-3 [overflow-wrap:anywhere]">{hint}</p> : null}
      </div>
      {children ? <div className="ml-auto flex shrink-0 justify-end">{children}</div> : null}
      {sub ? <div className="w-full min-w-0">{sub}</div> : null}
    </div>
  );
}

/** A saved model the catalog no longer lists still shows, so the select never reads blank. */
function speechChoicesWithSaved(choices: MeetingsView["speechModels"]["gateway"], saved: string) {
  return choices.some(c => c.model === saved) ? choices : [{ model: saved, name: saved, family: "realtime" as const, price: null, callPrice: null }, ...choices];
}
