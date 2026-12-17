"use client";
import { PHONE_WAKE_DEFAULT, type WakePolicy } from "@controlclaw/meetings";
import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { voiceChanges } from "../lib/phone-voice";
import { hint, LimitFields, SpeechFields, useSpeechPick, type Agent, type Assignment, type PhoneInput, type Speech } from "./PhoneFields";

/** Where the form starts, when it should not start from the number's saved settings (demos). */
export type VoiceDraft = {
  realtime?: boolean;
  providerKey?: string;
  model?: string;
  wake?: WakePolicy;
  minutes?: string;
  concurrent?: string;
};

type Props = {
  a: Assignment;
  agent: Agent;
  providers: Speech[];
  realtimeSupported: boolean;
  onSubmit: (input: PhoneInput) => void;
};

/**
 * Voice settings of the assigned number (T-phonevoice): speech mode, provider and model, wake
 * words and call limits, saved together. The firewall asks for one code when the save binds a new
 * speech model or raises a limit; the rest applies at once. `footer` renders the buttons, so the
 * dialog can keep them out of its scrolling area.
 */
export function PhoneVoiceForm({
  a,
  agent,
  providers,
  realtimeSupported,
  onSubmit,
  draft,
  footer,
}: Props & { draft?: VoiceDraft; footer: (canSave: boolean) => ReactNode }) {
  const [realtime, setRealtime] = useState(draft?.realtime ?? !!a.speech);
  const pick = useSpeechPick(providers, agent, a.speech, draft);
  const [wake, setWake] = useState<WakePolicy>(draft?.wake ?? a.wake ?? PHONE_WAKE_DEFAULT);
  const [minutes, setMinutes] = useState(draft?.minutes ?? String((a.maxDurationSeconds ?? 300) / 60));
  const [concurrent, setConcurrent] = useState(draft?.concurrent ?? String(a.maxConcurrentCalls ?? 1));
  const { chosen, model } = pick;
  const speech = realtime && chosen && model ? { provider: chosen.provider, credentialId: chosen.credentialId, model, maxMinutes: 5 as const } : null;
  const whole = (v: string, max: number) => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= max;
  const limitsValid = whole(minutes, 60) && whole(concurrent, 5);
  const next = {
    speech,
    ...(realtime && agent.wakeSupported ? { wake } : {}),
    maxDurationSeconds: Number(minutes) * 60,
    maxConcurrentCalls: Number(concurrent),
  };
  const nameOf = (m: string) => pick.choices.find((c) => c.model === m)?.name ?? m;
  const { changes, coded } = limitsValid ? voiceChanges(a, next, (s) => nameOf(s.model)) : { changes: [], coded: [] };
  return (
    <>
      <form
        id="phone-voice-form"
        className="-mx-6 min-h-0 flex-1 space-y-5 overflow-y-auto px-6"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit({ action: "voice", ...next });
        }}
      >
        <RadioGroup value={realtime ? "realtime" : "classic"} onValueChange={(v) => setRealtime(v === "realtime")} aria-label="Speech" className="gap-2">
          {(
            [
              ["realtime", "Realtime voice", "Talk naturally and interrupt. Audio goes to the speech provider you pick.", !realtimeSupported],
              ["classic", "Classic", "Speak, pause, then the agent answers. No speech provider.", false],
            ] as const
          ).map(([value, title, text, disabled]) => (
            <label
              key={value}
              className="flex cursor-pointer items-start gap-3 rounded-md border border-line p-3 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60 has-[[data-state=checked]]:border-ink-3"
            >
              <RadioGroupItem value={value} disabled={disabled} className="mt-0.5" data-testid={`phone-voice-${value}`} />
              <span className="min-w-0">
                <span className="block text-[13px] font-medium text-ink">{title}</span>
                <span className={`block ${hint}`}>{text}</span>
              </span>
            </label>
          ))}
        </RadioGroup>
        {!realtimeSupported && <p className={hint}>Update your firewall, then press Refresh, to turn on realtime voice.</p>}
        {realtime && <SpeechFields providers={providers} agent={agent} pick={pick} wake={wake} setWake={setWake} idPrefix="phone-voice" />}
        <div className="border-t border-line pt-4">
          <LimitFields minutes={minutes} concurrent={concurrent} setMinutes={setMinutes} setConcurrent={setConcurrent} />
        </div>
        <div className="space-y-2 rounded-md bg-bg-2 p-3 text-[12.5px] text-ink-2" data-testid="phone-voice-changes" aria-live="polite">
          {changes.length ? (
            <>
              <div className="font-medium text-ink">Saving changes</div>
              <ul className="list-disc space-y-0.5 pl-5">
                {changes.map((c) => (
                  <li key={c} className="break-words">
                    {c}
                  </li>
                ))}
              </ul>
              <p data-testid="phone-voice-code">
                {coded.length
                  ? "Your firewall sends a 6-digit code to your approved channel. Read its summary before you enter the code."
                  : "No code needed."}
              </p>
            </>
          ) : (
            <p>No changes yet.</p>
          )}
          <p>Saving sets up the phone plugin on the agent again. Calls in progress end.</p>
        </div>
      </form>
      {footer(changes.length > 0 && (!realtime || !!speech))}
    </>
  );
}

export function PhoneVoiceDialog({ onClose, ...props }: Props & { onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="flex max-h-[90vh] flex-col sm:max-w-[520px]" data-testid="phone-voice-dialog">
        <DialogHeader>
          <DialogTitle className="pr-6">Voice settings for {props.a.number}</DialogTitle>
          <DialogDescription>How the agent speaks on calls, the names it answers to, and how long calls last.</DialogDescription>
        </DialogHeader>
        <PhoneVoiceForm
          {...props}
          footer={(canSave) => (
            <DialogFooter>
              <Button variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" form="phone-voice-form" disabled={!canSave} data-testid="phone-voice-submit">
                Save
              </Button>
            </DialogFooter>
          )}
        />
      </DialogContent>
    </Dialog>
  );
}
