"use client";
import { useState } from "react";
import { X } from "lucide-react";
import { wakeWordProblem, wakeWordWarning, type WakePolicy } from "@controlclaw/meetings";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";

/**
 * Wake words, shared by Meetings and Phone (docs/plans/gpt-live-and-wake-word.md, D4): whether the
 * agent answers only when called by name, and which names. One to five names; common words are
 * refused, short ones get a warning.
 */
export function WakeWordsField({
  value,
  onChange,
  disabled,
  surface,
  id = "wake-words",
  namesOnly = false,
}: {
  value: WakePolicy;
  onChange: (value: WakePolicy) => void;
  disabled?: boolean;
  surface: "meeting" | "call";
  id?: string;
  /** Only the names, always shown: the on/off choice is made elsewhere (the Listening row of the Meetings tab). */
  namesOnly?: boolean;
}) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const add = () => {
    const word = draft.trim().replace(/\s+/g, " ");
    if (!word) return;
    const problem = wakeWordProblem(word);
    if (problem) return setError(problem);
    if (value.words.some((w) => w.toLowerCase() === word.toLowerCase())) return setError("Already in the list");
    if (value.words.length >= 5) return setError("Up to five names");
    onChange({ ...value, words: [...value.words, word] });
    setDraft("");
    setError("");
  };
  const warnings = value.words.map((w) => [w, wakeWordWarning(w)] as const).filter(([, warning]) => warning);
  const hint = value.enabled
    ? surface === "meeting"
      ? "The agent stays quiet until a request starts with one of these names."
      : "The agent answers only when the caller starts with one of these names. Useful on speakerphone."
    : surface === "meeting"
      ? "The agent answers when someone addresses it, without a name."
      : "The agent answers every turn of the call.";
  return (
    <div className="grid content-start gap-3 text-sm text-ink-2">
      {!namesOnly && <label htmlFor={`${id}-switch`} className="flex items-center justify-between gap-3">
        <span className="font-medium text-ink">Answer only when called by name</span>
        <Switch
          id={`${id}-switch`}
          checked={value.enabled}
          disabled={disabled}
          onCheckedChange={(enabled) => onChange({ ...value, enabled })}
        />
      </label>}
      {!namesOnly && <span className="text-xs text-ink-3">{hint}</span>}
      {(value.enabled || namesOnly) && (
        <div className="grid gap-2">
          <span>Names</span>
          <div className="flex flex-wrap gap-2" data-testid={`${id}-list`}>
            {value.words.map((w) => (
              <Badge key={w} variant="secondary" className="max-w-full gap-1 py-1 pl-2.5 pr-1 text-[13px]">
                <span className="truncate">{w}</span>
                <button
                  type="button"
                  aria-label={`Remove ${w}`}
                  disabled={disabled || value.words.length < 2}
                  onClick={() => onChange({ ...value, words: value.words.filter((x) => x !== w) })}
                  className="rounded-sm p-0.5 text-ink-3 hover:text-ink disabled:opacity-40"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </Badge>
            ))}
          </div>
          {value.words.length < 5 && (
            <div className="flex gap-2">
              <Input
                id={id}
                aria-label="Add a name"
                placeholder="Add a name"
                value={draft}
                disabled={disabled}
                maxLength={32}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setError("");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    add();
                  }
                }}
                className="h-10 min-w-0 flex-1 bg-bg"
              />
              <Button type="button" variant="outline" disabled={disabled || !draft.trim()} onClick={add} className="h-10 shrink-0">
                Add
              </Button>
            </div>
          )}
          {error && <span className="text-xs text-red-600 dark:text-red-400">{error}</span>}
          {warnings.map(([w, warning]) => (
            <span key={w} className="text-xs text-amber-700 dark:text-amber-400">
              {w}: {warning}.
            </span>
          ))}
          <span className="text-xs text-ink-3">
            {value.enabled ? "Use a distinctive name. Common words start the agent by mistake." : "The agent answers to these names, and to a follow-up without one."}
          </span>
        </div>
      )}
    </div>
  );
}
