"use client";
import { NativeSelect } from "@/components/ui/native-select";
import type { SpeechPolicy, WakePolicy } from "@controlclaw/meetings";
import { useState } from "react";
import { Input } from "@/components/ui/input";
import { SpeechModelSelect } from "@/app/(meetings)/components/SpeechModelSelect";
import { WakeWordsField } from "@/app/(meetings)/components/WakeWordsField";
import { agentSpeechFamilies, defaultSpeechModel } from "@/app/(meetings)/lib/speech";
import type { getPhone } from "../lib/phone.server";
import type { phoneInput, PhoneSummary } from "../lib/phone.schema";
import type { z } from "zod";

/** Form pieces shared by the Phone dialogs (PhonePanel.tsx, PhoneVoiceSettings.tsx). */

export type PhoneView = Awaited<ReturnType<typeof getPhone>>;
export type PhoneInput = z.infer<typeof phoneInput>;
export type Assignment = NonNullable<PhoneSummary["assignment"]>;
export type Speech = PhoneView["speechProviders"][number];
export type Agent = PhoneView["agents"][number];

export const select = "h-9 w-full rounded-md border border-line bg-surface px-3 text-sm text-ink";
export const label = "block space-y-1.5 text-[13px] font-medium text-ink";
export const hint = "text-[12.5px] text-ink-2";

/** Minutes per call and calls at once. Shared by the assign, limits and voice settings modals. */
export function LimitFields({
  minutes,
  concurrent,
  setMinutes,
  setConcurrent,
}: {
  minutes: string;
  concurrent: string;
  setMinutes: (v: string) => void;
  setConcurrent: (v: string) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-3">
        <label className={label}>
          <span>Minutes per call</span>
          <Input type="number" min={1} max={60} step={1} required value={minutes} onChange={(e) => setMinutes(e.target.value)} />
        </label>
        <label className={label}>
          <span>Calls at once</span>
          <Input type="number" min={1} max={5} step={1} required value={concurrent} onChange={(e) => setConcurrent(e.target.value)} />
        </label>
      </div>
      <p className={hint}>1–60 minutes, up to 5 calls at once. Raising a limit can raise your Twilio bill and needs a code.</p>
    </div>
  );
}

/**
 * The speech provider and model picked in a dialog, starting from a number's current speech when it
 * has one (or from `start`, for demos).
 */
export function useSpeechPick(
  providers: Speech[],
  agent: Agent | undefined,
  initial?: SpeechPolicy | null,
  start?: { providerKey?: string; model?: string },
) {
  const [speechKey, setSpeechKey] = useState(start?.providerKey ?? (initial ? `${initial.provider}:${initial.credentialId}` : ""));
  const chosen = providers.find((p) => `${p.provider}:${p.credentialId}` === speechKey) ?? providers.find((p) => p.provider === "gateway");
  // The models this agent's voice adapter can run with the chosen provider (D13/D14).
  const choices = agent && chosen ? agent.speechModels[chosen.provider] : [];
  const [pick, setPick] = useState(start?.model ?? initial?.model ?? "");
  // The number's own model stays picked even when the catalog stopped listing it.
  const kept = !!initial && initial.provider === chosen?.provider && initial.credentialId === chosen.credentialId && pick === initial.model;
  const model = choices.some((c) => c.model === pick) || kept ? pick : defaultSpeechModel(choices);
  return { chosen, setSpeechKey, choices, model, setPick };
}
export type SpeechPick = ReturnType<typeof useSpeechPick>;

/** Speech provider, model with its price, wake words and who pays. Shared by the assign and the voice settings dialogs. */
export function SpeechFields({
  providers,
  agent,
  pick,
  wake,
  setWake,
  idPrefix,
}: {
  providers: Speech[];
  agent: Agent | undefined;
  pick: SpeechPick;
  wake: WakePolicy;
  setWake: (w: WakePolicy) => void;
  idPrefix: string;
}) {
  const { chosen, model } = pick;
  return (
    <>
      <label className={label}>
        <span>Speech provider</span>
        <NativeSelect
          className={select}
          required
          value={chosen ? `${chosen.provider}:${chosen.credentialId}` : ""}
          onChange={(e) => pick.setSpeechKey(e.target.value)}
          data-testid={`${idPrefix}-provider`}
        >
          <option value="">Choose a speech provider</option>
          {providers.map((p) => (
            <option key={`${p.provider}:${p.credentialId}`} value={`${p.provider}:${p.credentialId}`}>
              {p.label}
            </option>
          ))}
        </NativeSelect>
      </label>
      {agent && chosen && model && (
        <SpeechModelSelect
          id={`${idPrefix}-speech-model`}
          surface="call"
          value={model}
          choices={pick.choices}
          legacy={chosen.provider !== "codex" && !agentSpeechFamilies(agent.speechFamilies).length}
          onChange={pick.setPick}
        />
      )}
      {agent?.wakeSupported && <WakeWordsField value={wake} onChange={setWake} surface="call" id={`${idPrefix}-wake`} />}
      <p className={hint}>
        {chosen?.provider === "codex"
          ? "Uses your ChatGPT/Codex subscription and its limits."
          : chosen?.credentialId === "included"
            ? "Uses your included AI credit."
            : "Billed to the provider account you picked."}{" "}
        Twilio bills calls separately. The call limit caps minutes, not dollars. If realtime fails, the call falls back to classic speech.
      </p>
    </>
  );
}
