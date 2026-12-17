"use client";

import { useEffect, useState } from "react";
import { Clock, Loader2, Sparkles, Stethoscope } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { orpc } from "@/lib/orpc.client";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { confirmDoctorCode } from "@/app/(doctor)/lib/doctor-confirm";
import { DOCTOR_CLI_NAMES, DOCTOR_QUESTION_MAX, doctorNoCredential, withLiveModels, type DoctorSessionView, type DoctorView } from "@/app/(doctor)/lib/doctor.schema";
import { DoctorPickers, useDoctorChoice } from "@controlclaw/console-ui/firewall/doctor";
import { notesLine } from "../lib/finding-view";

/** Status reads that may fail in a row while waiting for the code before the dialog gives up. */
const STATUS_RETRIES = 5;
/** How long the dialog waits for the firewall to send the code before it gives up on the proposal. */
const CODE_WAIT_MS = 120_000;

export type AskDoctorDemo = {
  view: DoctorView;
  notes: { chars: number; fingerprint: string } | null;
  /** Start with the pickers open. */
  changing?: boolean;
};

/**
 * Ask Doctor on a finding (docs/features/agent-doctor.md#starting-from-a-finding): one dialog with an
 * (mount it afresh for each opening, with `key`, so it starts from the question it was opened with)
 * optional question and Doctor's pick, then the firewall's code, then the firewall's chat, signed in.
 *
 * The chat opens in this tab, not a new one: it opens only once the firewall has accepted the code and
 * started the session, which can take a minute after the click, and a browser blocks a tab opened that
 * long after a click. The firewall's chat has "Back to console".
 */
export function AskDoctorDialog({
  open,
  onOpenChange,
  findingId,
  agent,
  question: initialQuestion,
  takesQuestion,
  resume,
  live = true,
  demo,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  findingId: string;
  agent: { id: string; name: string | null };
  /** Prefilled, from "Ask Doctor to find the process" or the composer. */
  question: string;
  /** The firewall takes a question (`doctor_finding_question`); an older one starts without. */
  takesQuestion: boolean;
  /** A session from this finding still waiting for its code: the dialog goes straight to the code step. */
  resume?: string;
  /** Off on demo pages: no calls. */
  live?: boolean;
  demo?: AskDoctorDemo;
}) {
  const [view, setView] = useState<DoctorView | null>(demo?.view ?? null);
  const [notes, setNotes] = useState<AskDoctorDemo["notes"]>(demo?.notes ?? null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [question, setQuestion] = useState(initialQuestion);
  const [changing, setChanging] = useState(!!demo?.changing);
  const choice = useDoctorChoice(view?.credentials ?? null);
  const [busy, setBusy] = useState(!!resume && live);
  const [error, setError] = useState<string | null>(null);
  // The session once proposed: the code dialog takes over when the firewall has sent the code.
  const [session, setSession] = useState<DoctorSessionView | null>(null);
  const [failedReads, setFailedReads] = useState(0);
  // The code was accepted: Doctor runs, so closing the dialog must not stop it.
  const [started, setStarted] = useState(false);

  // A session that is already waiting: read it, and the code step takes over.
  useEffect(() => {
    if (!open || !live || !resume) return;
    let active = true;
    orpc.doctor.status({ sessionId: resume }).then(
      (r) => {
        if (!active) return;
        if (r.session.state === "proposed") setSession(r.session);
        else {
          setBusy(false);
          setError(r.session.state === "running" ? "Doctor is already running. Open its chat from the finding." : (r.session.endReason ?? "That Doctor session has ended."));
        }
      },
      () => {
        if (!active) return;
        setBusy(false);
        setError("Couldn’t read the Doctor session. Try again.");
      },
    );
    return () => {
      active = false;
    };
  }, [open, live, resume]);

  useEffect(() => {
    if (!open || !live) return;
    let active = true;
    void Promise.all([orpc.doctor.get({ vmId: agent.id }), orpc.activity.findingDoctorPreview({ id: findingId })]).then(
      ([v, p]) => {
        if (!active) return;
        setView(v);
        setNotes(p.notes);
        // The agents' own model lists, when they come.
        orpc.doctor.models({ vmId: agent.id }).then((m) => active && setView((old) => (old ? withLiveModels(old, m.credentials) : old)), () => undefined);
      },
      (e: unknown) => active && setLoadError(e instanceof Error ? e.message : "Couldn’t read Doctor for this agent."),
    );
    return () => {
      active = false;
    };
  }, [open, live, agent.id, findingId]);

  // Waiting for the firewall's code: read the session until it says where the code went.
  useEffect(() => {
    if (!live || !session || session.state !== "proposed" || session.sentVia) return;
    const timer = setTimeout(() => {
      orpc.doctor.status({ sessionId: session.id }).then(
        (r) => {
          setFailedReads(0);
          if (r.session.state === "proposed") return setSession(r.session);
          setBusy(false);
          setError(r.session.endReason ?? "Your firewall didn’t start Doctor.");
          setSession(null);
        },
        () => {
          // A failed read is tried again (a new object runs this effect again), up to a point.
          if (failedReads + 1 >= STATUS_RETRIES) {
            // Cleared, so "Send the code" works again; a code that still arrives is entered from the finding.
            setBusy(false);
            setFailedReads(0);
            setSession(null);
            setError("Couldn’t hear from your firewall. If a code arrives, open Ask Doctor again to enter it.");
            return;
          }
          setFailedReads((n) => n + 1);
          setSession((s) => (s ? { ...s } : s));
        },
      );
    }, 1500);
    return () => clearTimeout(timer);
  }, [live, session, failedReads]);

  // The firewall never said where it sent the code: the proposal is expired, and Send works again.
  const waitingId = live && session && session.state === "proposed" && !session.sentVia ? session.id : null;
  useEffect(() => {
    if (!waitingId) return;
    const timer = setTimeout(() => {
      void orpc.doctor.stop({ sessionId: waitingId }).catch(() => undefined);
      setSession(null);
      setFailedReads(0);
      setBusy(false);
      setError("Your firewall didn’t send a code. Check that it’s online, then send again.");
    }, CODE_WAIT_MS);
    return () => clearTimeout(timer);
  }, [waitingId]);

  const pick = view ? choice : null;
  const selectedModel = choice.model;
  const blocked = !view
    ? null
    : !view.canManage
      ? "Only owners and admins can start Doctor."
      : !view.supported
        ? view.reason
        : !view.firewallOnline
          ? "Your firewall isn’t answering. Doctor runs there, so it can’t start until it’s back."
          : !pick?.credential
            ? doctorNoCredential(view)
            : null;
  const name = agent.name ?? "the agent";
  const waitingForCode = !!session && session.state === "proposed" && !session.sentVia;
  // An older firewall takes no question: a prefilled one is not shown as if it would go.
  const droppedQuestion = !takesQuestion && !!question.trim();

  async function send() {
    if (!pick?.credential || !live) return;
    setBusy(true);
    setError(null);
    try {
      const { sessionId } = await orpc.activity.startFindingDoctor({
        id: findingId,
        cli: pick.cli,
        credentialId: pick.credential.id,
        model: selectedModel,
        ...(takesQuestion && question.trim() ? { question: question.trim() } : {}),
        ...(notes ? { notesFingerprint: notes.fingerprint } : {}),
      });
      const { session: s } = await orpc.doctor.status({ sessionId });
      if (s.state === "proposed") return setSession(s);
      setError(s.endReason ?? "Your firewall didn’t start Doctor.");
      setBusy(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t start Doctor. Try again.");
      setBusy(false);
      // The notes may have changed (a follow-up finished): show what would go now.
      orpc.activity.findingDoctorPreview({ id: findingId }).then((p) => setNotes(p.notes), () => undefined);
    }
  }

  const showCode = !!session && session.state === "proposed" && !!session.sentVia;
  return (
    <>
      {/* Closable while the code is on its way: the finding then offers Enter the code and Cancel it. */}
      <Dialog open={open && !showCode} onOpenChange={(o) => (!busy || waitingForCode) && onOpenChange(o)}>
        <DialogContent className="max-w-[540px]" data-testid="ask-doctor-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2.5">
              <span className="grid h-7 w-7 shrink-0 place-items-center rounded-[8px] bg-ink text-surface">
                <Stethoscope className="h-[15px] w-[15px]" />
              </span>
              Ask Doctor on {name}
            </DialogTitle>
            <DialogDescription>A coding agent on your firewall, with root access to this agent. It finds out what sends these requests and why, and asks before it changes anything.</DialogDescription>
          </DialogHeader>
          {loadError ? (
            <p role="alert" className="text-[13px] text-block-fg">
              {loadError}
            </p>
          ) : !view ? (
            <p className="flex items-center gap-2 text-[13px] text-ink-2">
              <Loader2 className="h-4 w-4 animate-spin" /> Reading Doctor for {name}…
            </p>
          ) : (
            <div className="flex min-w-0 flex-col gap-3">
              <label htmlFor="ask-doctor-question" className="-mb-1.5 text-[13px] font-medium text-ink">
                What should Doctor find out?
              </label>
              <Textarea
                id="ask-doctor-question"
                rows={3}
                value={takesQuestion ? question : ""}
                maxLength={DOCTOR_QUESTION_MAX}
                disabled={!takesQuestion || busy}
                placeholder={takesQuestion ? "Optional. Without a question it starts from the finding." : "Update your firewall to add a question. Doctor starts from the finding."}
                onChange={(e) => setQuestion(e.target.value)}
                className="text-[13.5px]"
                data-testid="ask-doctor-question"
              />
              {droppedQuestion ? (
                <p className="-mt-1 text-[12.5px] text-ink-2" data-testid="ask-doctor-question-dropped">
                  Your firewall can’t take a question yet, so Doctor starts from the finding without “{question.trim().slice(0, 80)}
                  {question.trim().length > 80 ? "…" : ""}”. You can ask it in Doctor’s chat.
                </p>
              ) : null}
              <p className="flex items-start gap-2 text-[12.5px] text-ink-2" data-testid="ask-doctor-notes">
                <Sparkles className="mt-[3px] h-[13px] w-[13px] shrink-0 text-brand" />
                <span>
                  It starts with this finding
                  {notes ? (
                    <>
                      {" "}
                      and the investigation&apos;s notes <span className="whitespace-nowrap">({notesLine(notes)})</span>
                    </>
                  ) : null}
                  .
                </span>
              </p>
              <div className="flex flex-wrap items-center gap-3 rounded-[10px] border border-line px-3 py-2.5 text-[13px]" data-testid="ask-doctor-runs-with">
                <div className="min-w-0 flex-1">
                  <div className="text-[11.5px] text-ink-2">Runs with</div>
                  <div className="text-ink [overflow-wrap:anywhere]">
                    {pick?.credential ? `${DOCTOR_CLI_NAMES[pick.cli]} · ${pick.credential.label} · ${choice.modelName}` : "No AI provider"}
                    {choice.isDefault && pick?.credential ? <span className="text-ink-2"> (picked from what your organization has)</span> : null}
                  </div>
                </div>
                <button type="button" className="text-[13px] font-medium text-brand hover:underline" aria-expanded={changing} aria-controls="ask-doctor-pickers" onClick={() => setChanging((c) => !c)} data-testid="ask-doctor-change">
                  {changing ? "Done" : "Change"}
                </button>
              </div>
              {changing ? (
                <div id="ask-doctor-pickers" className="grid gap-2 sm:grid-cols-3">
                  <DoctorPickers choice={choice} labelClassName="flex min-w-0 flex-col gap-1 text-[12px] text-ink-2" selectClassName="h-9 px-2.5 text-[13px]" />
                </div>
              ) : null}
              <p className="m-0 flex items-center gap-1.5 text-[12px] text-ink-2">
                <Clock className="h-3 w-3 shrink-0" />
                Up to 1 hour. The chat stays on your firewall, encrypted, for 7 days.{" "}
                {pick?.credential?.provider === "openai_codex" ? "Uses your ChatGPT subscription’s limits." : pick?.credential?.provider === "controlclaw_included" ? "Counts against your included AI." : "Billed by your provider."}
              </p>
              {blocked ? (
                <p role="alert" className="text-[12.5px] text-ink" data-testid="ask-doctor-blocked">
                  {blocked}
                </p>
              ) : null}
              {error ? (
                <p role="alert" className="text-[12.5px] text-block-fg">
                  {error}
                </p>
              ) : null}
              {waitingForCode ? (
                <p className="flex items-center gap-2 text-[12.5px] text-ink-2" data-testid="ask-doctor-sending">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Your firewall is sending the code…
                </p>
              ) : null}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={busy && !waitingForCode} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button disabled={busy || !view || !!blocked || !selectedModel} onClick={() => void send()} data-testid="ask-doctor-send">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Send the code
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmCodeDialog
        change={
          open && showCode && session
            ? { id: session.id, summary: session.summary, sentVia: session.sentVia!, expiresAt: session.expiresAt, attemptsLeft: session.attemptsLeft }
            : null
        }
        state={{ busy: false, error: null, note: null }}
        sender="Your firewall"
        warning={`This lets Doctor look into the finding on ${name}, with root access, for up to one hour. Once it starts, its chat opens on your firewall.`}
        onCancel={() => {
          const id = session?.id;
          setSession(null);
          setBusy(false);
          onOpenChange(false);
          // Only a proposal is cancelled. Once the code was accepted Doctor runs (even if its chat
          // could not be opened from here): closing leaves it running, and the finding opens it.
          if (!id || !live || started) return;
          void orpc.doctor
            .status({ sessionId: id })
            .then((r) => (r.session.state === "proposed" ? orpc.doctor.stop({ sessionId: id }) : undefined))
            .catch(() => undefined);
        }}
        onSubmit={async (code, onApplying) => {
          if (!session) return;
          // Kept while it is still waiting (the attempts left change); once it runs, the code dialog
          // stays on its "applying" state until the chat opens.
          await confirmDoctorCode(session, code, (next) => next.state === "proposed" && setSession(next));
          setStarted(true);
          onApplying();
          // Straight into the firewall's chat, signed in with the one-time link the console signs.
          const { url } = await orpc.doctor.chat({ sessionId: session.id });
          window.location.assign(url);
        }}
      />
    </>
  );
}
