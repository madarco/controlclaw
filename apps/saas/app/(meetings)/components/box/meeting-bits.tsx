"use client";

import { useEffect, useState } from "react";
import { Mic } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { MeetingsBoxState, MeetingState } from "@controlclaw/meetings/archive";
import { normalizeMeetLink, type MeetingMode } from "@controlclaw/meetings";
import { wakeHint } from "../../lib/meetings-view";

/** Small pieces the Meetings page and one meeting's page share. */

export const POLL_MS = 5000;
export const LIVE: MeetingState[] = ["joining", "waiting", "active", "leaving"];
export const MODE_LABEL: Record<MeetingMode, string> = { transcript: "Transcript", bidi: "Bidi" };
const MODE_HINT: Record<MeetingMode, string> = {
  transcript: "Listens and keeps a transcript. Needs captions on in the meeting.",
  bidi: "Realtime conversation: people in the meeting can talk to the agent.",
};
const STATE_LABEL: Record<MeetingState, string> = {
  joining: "Joining",
  waiting: "Waiting to be let in",
  active: "In the meeting",
  leaving: "Leaving",
  failed: "Failed",
  complete: "Ended",
};
export const DELETE_NOTE =
  "Backups still hold copies: seven daily and four weekly, plus a day of grace. The newest copy stays until a newer backup exists. See Backups in your console for what remains. Exports you made yourself stay.";

const PILL = "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11.5px] font-medium whitespace-nowrap";
export type PillTone = "allow" | "ask" | "block" | "brand" | "neutral";
const PILL_TONE: Record<PillTone, string> = {
  allow: "bg-allow-soft text-allow-fg",
  ask: "bg-ask-soft text-ask-fg",
  block: "bg-block-soft text-block-fg",
  brand: "bg-brand-soft text-brand-soft-fg",
  neutral: "bg-bg-2 text-ink-2",
};

export function Pill({ tone = "neutral", children, className }: { tone?: PillTone; children: React.ReactNode; className?: string }) {
  return <span className={cn(PILL, PILL_TONE[tone], className)}>{children}</span>;
}

export function StatePill({ state }: { state: MeetingState }) {
  const live = LIVE.includes(state);
  return (
    <Pill tone={state === "failed" ? "block" : live ? "allow" : "neutral"}>
      {live && <span className="h-1.5 w-1.5 rounded-full bg-allow" />}
      {STATE_LABEL[state]}
    </Pill>
  );
}

export function ModePill({ mode }: { mode: MeetingMode }) {
  return (
    <Pill tone={mode === "bidi" ? "brand" : "neutral"}>
      {mode === "bidi" && <Mic className="h-3 w-3" aria-hidden />}
      {MODE_LABEL[mode]}
    </Pill>
  );
}

/** "10:18:00" in the browser's time zone. */
export function clockSeconds(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** A section card with a header row. */
export function Panel({ title, aside, children, className, testId, tone }: { title?: React.ReactNode; aside?: React.ReactNode; children: React.ReactNode; className?: string; testId?: string; tone?: "live" }) {
  return (
    <section
      className={cn("min-w-0 overflow-hidden rounded-xl border bg-surface", tone === "live" ? "border-block-border" : "border-line", className)}
      data-testid={testId}
    >
      {title !== undefined && (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-line px-4 py-3">
          <h2 className="text-[14px] font-semibold text-ink">{title}</h2>
          {aside}
        </div>
      )}
      {children}
    </section>
  );
}

/** Confirmation for one meeting or all of them: what goes, and what stays in backups. */
export function DeleteDialog({ target, busy, onCancel, onConfirm }: { target: "all" | "one" | null; busy: boolean; onCancel: () => void; onConfirm: () => void }) {
  return (
    <Dialog open={target !== null} onOpenChange={(o) => !o && onCancel()}>
      <DialogContent className="max-w-[440px]">
        <DialogHeader>
          <DialogTitle>{target === "all" ? "Delete all meetings?" : "Delete this meeting?"}</DialogTitle>
          <DialogDescription>
            {target === "all" ? "This removes every transcript and its notes from this agent." : "This removes its transcript and notes from this agent."} {DELETE_NOTE}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline-surface" onClick={onCancel}>Cancel</Button>
          <Button variant="destructive" disabled={busy} onClick={onConfirm}>{busy ? "Deleting…" : target === "all" ? "Delete all" : "Delete meeting"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ModeChoice({ modes, value, onChange, name, wake }: { modes: MeetingMode[]; value: MeetingMode; onChange: (m: MeetingMode) => void; name: string; wake?: MeetingsBoxState["wake"] }) {
  return (
    <div role="radiogroup" aria-label="Meeting mode" className="grid gap-2 sm:grid-cols-2">
      {modes.map((m) => (
        <label
          key={m}
          className={cn(
            "flex cursor-pointer flex-col gap-0.5 rounded-lg border px-3 py-2.5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-brand",
            value === m ? "border-brand bg-brand-soft" : "border-line hover:bg-bg",
          )}
        >
          <span className="flex items-center gap-2 text-[13.5px] font-medium text-ink">
            <input type="radio" name={name} value={m} checked={value === m} onChange={() => onChange(m)} className="accent-[var(--brand)]" />
            {MODE_LABEL[m]}
          </span>
          <span className="text-[12px] leading-snug text-ink-2">
            {MODE_HINT[m]}
            {m === "bidi" && ` ${wakeHint(wake)}`}
          </span>
        </label>
      ))}
    </div>
  );
}

export function JoinDialog({ open, state, busy, error, onClose, onJoin }: { open: boolean; state: MeetingsBoxState; busy: boolean; error: string | null; onClose: () => void; onJoin: (url: string, mode: MeetingMode) => void }) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-[520px]">{open && <JoinForm state={state} busy={busy} error={error} onClose={onClose} onJoin={onJoin} />}</DialogContent>
    </Dialog>
  );
}

/** Mounted each time the dialog opens, so it starts empty on the agent's default mode. */
function JoinForm({ state, busy, error, onClose, onJoin }: { state: MeetingsBoxState; busy: boolean; error: string | null; onClose: () => void; onJoin: (url: string, mode: MeetingMode) => void }) {
  const [url, setUrl] = useState("");
  const [linkError, setLinkError] = useState<string | null>(null);
  const [mode, setMode] = useState<MeetingMode>(state.supportedModes.includes(state.defaultMode) ? state.defaultMode : "transcript");
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        // A pasted link may carry ?authuser=0 or lack https://; the agent gets the plain link.
        try {
          setLinkError(null);
          onJoin(normalizeMeetLink(url), mode);
        } catch (err) {
          setLinkError((err as Error).message);
        }
      }}
    >
      <DialogHeader>
        <DialogTitle>Join a meeting</DialogTitle>
        <DialogDescription>
          The agent joins {state.signin?.status === "ready" ? <>as <span className="break-all">{state.signin.account}</span></> : "as a guest"} with the camera off. One meeting at a time.
        </DialogDescription>
      </DialogHeader>
      <label className="flex flex-col gap-1.5">
        <span className="text-[13px] font-medium text-ink">Google Meet link</span>
        <Input type="text" inputMode="url" required autoComplete="off" placeholder="https://meet.google.com/abc-defg-hij" value={url} onChange={(e) => setUrl(e.target.value)} />
      </label>
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-medium text-ink">Mode</span>
        <ModeChoice modes={state.supportedModes} value={mode} onChange={setMode} name="join-mode" wake={state.wake} />
      </div>
      {(linkError ?? error) && <p role="alert" className="text-[12.5px] text-block-fg">{linkError ?? error}</p>}
      <DialogFooter>
        <Button type="button" variant="outline-surface" onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="brand" disabled={busy || !url.trim()}>{busy ? "Joining…" : "Join meeting"}</Button>
      </DialogFooter>
    </form>
  );
}

/** Switching the live meeting's mode: closes audio and rejoins, so it asks first. */
export function SwitchModeDialog({ open, state, current, busy, onClose, onSwitch }: { open: boolean; state: MeetingsBoxState; current: MeetingMode; busy: boolean; onClose: () => void; onSwitch: (m: MeetingMode) => void }) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-[520px]">{open && <SwitchForm state={state} current={current} busy={busy} onClose={onClose} onSwitch={onSwitch} />}</DialogContent>
    </Dialog>
  );
}

function SwitchForm({ state, current, busy, onClose, onSwitch }: { state: MeetingsBoxState; current: MeetingMode; busy: boolean; onClose: () => void; onSwitch: (m: MeetingMode) => void }) {
  const [mode, setMode] = useState<MeetingMode>(state.supportedModes.find((m) => m !== current) ?? current);
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        onSwitch(mode);
      }}
    >
      <DialogHeader>
        <DialogTitle>Switch mode</DialogTitle>
        <DialogDescription>Switching closes audio and rejoins. Expect a gap, and the host may have to let the agent in again.</DialogDescription>
      </DialogHeader>
      <ModeChoice modes={state.supportedModes} value={mode} onChange={setMode} name="switch-mode" wake={state.wake} />
      <DialogFooter>
        <Button type="button" variant="outline-surface" onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="brand" disabled={busy || mode === current}>{mode === current ? "Switch mode" : `Switch to ${MODE_LABEL[mode]}`}</Button>
      </DialogFooter>
    </form>
  );
}

/** The time now, moved on every `ms`, for "24 min" and "this week" without reading the clock in render. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
