import { Loader2, RefreshCw } from "lucide-react";
import { Button } from "../ui/button";
import { cn } from "../lib/utils";
import type { LlmCheckLine } from "../lib/llm-check";

const TONE: Record<LlmCheckLine["tone"], string> = {
  allow: "text-allow",
  ask: "text-ask",
  block: "text-block",
  muted: "text-ink-2",
};

/**
 * A model key's or sign-in's live check: the Check button, and what the last check found
 * (`llmCheckLine`). The console's AI models page, an agent's Model tab and a standalone firewall's
 * AI model keys all show it; each runs the check its own way and passes the line in.
 */
export function CredentialCheck({
  line,
  checking,
  onCheck,
  disabled = false,
  className,
  "data-testid": testId = "credential-check",
}: {
  line: LlmCheckLine | null;
  checking: boolean;
  onCheck: () => void;
  disabled?: boolean;
  className?: string;
  "data-testid"?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-start gap-x-3 gap-y-1.5", className)} data-testid={testId}>
      <Button type="button" size="sm" variant="outline" disabled={disabled || checking} onClick={onCheck} data-testid={`${testId}-button`}>
        {checking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
        {checking ? "Checking…" : "Check"}
      </Button>
      {line && !checking ? (
        <p className={cn("min-w-0 flex-1 basis-48 pt-1 text-[12.5px] leading-snug", TONE[line.tone])} role="status" data-testid={`${testId}-line`} data-result={line.result}>
          {line.text}
        </p>
      ) : null}
    </div>
  );
}
