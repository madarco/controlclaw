"use client";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { SpeechChoice } from "../lib/speech";

/**
 * The speech model picker shared by Meetings and Phone: each model with its price, and a note when
 * the agent's voice adapter is too old for the newer models (it reports no speech families).
 */
export function SpeechModelSelect({
  value,
  choices,
  onChange,
  disabled,
  legacy,
  surface = "meeting",
  id = "speech-model",
}: {
  value: string;
  choices: readonly SpeechChoice[];
  onChange: (model: string) => void;
  disabled?: boolean;
  /** The agent runs an adapter that only knows one model: say how to get the others. */
  legacy?: boolean;
  /** Which price to show: an hour of meeting, or a minute of call. */
  surface?: "meeting" | "call";
  id?: string;
}) {
  const current = choices.find((c) => c.model === value);
  const priceOf = (c: SpeechChoice) => (surface === "call" ? c.callPrice : c.price);
  return (
    <div className="grid content-start gap-2 text-sm text-ink-2">
      <label htmlFor={id}>Speech model</label>
      <Select value={value} onValueChange={onChange} disabled={disabled || choices.length < 2}>
        <SelectTrigger id={id} aria-label="Speech model" className="h-10 w-full min-w-0 bg-bg">
          <SelectValue placeholder="Choose a model">{current?.name ?? value}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {choices.map((c) => (
            <SelectItem key={c.model} value={c.model} className="py-2">
              <span className="flex min-w-0 flex-col">
                <span className="text-ink">{c.name}</span>
                {priceOf(c) && <span className="text-xs text-ink-3">{priceOf(c)}</span>}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {current && priceOf(current) && <span className="text-xs text-ink-3">{sentence(priceOf(current)!)}</span>}
      {legacy && (
        <span className="text-xs text-ink-3">Update this agent to choose newer speech models.</span>
      )}
    </div>
  );
}

const sentence = (text: string) => text[0].toUpperCase() + text.slice(1) + ".";
