import Link from "next/link";
import { cn } from "@/lib/utils";
import { formatTokens, includedAiMeter, INCLUDED_AI_WARN_PERCENT } from "@/app/(llm)/lib/included-ai";
import type { IncludedAiView } from "@/app/(llm)/lib/included-ai.schema";
import { UsageBar } from "./console-ui";

/**
 * The Overview's third card: this month's included AI, used against what the plan includes (owner
 * decision 7). Same frame as `SparkStatCard`, with the month's bar where the others have a line:
 * the gateway reports a total per key, not an hourly count, so there is no line to draw.
 */
export function AiUsageCard({
  view,
  className,
}: {
  view: Pick<IncludedAiView, "available" | "state" | "usedTokens" | "includedTokens" | "resetsAt" | "platformPaused"> & Partial<Pick<IncludedAiView, "startsAutomatically" | "topupTokens">> | null;
  className?: string;
}) {
  // A new organisation reads `off` until its firewall's first heartbeat creates the key by itself.
  // It is drawn as on, at zero: telling that owner to turn it on is wrong (and the console has no
  // way to before the firewall is up).
  const meter = includedAiMeter(view);
  const on = !!view && !!meter;
  const pct = meter?.percent ?? 0;
  const resets = view?.resetsAt ? new Date(view.resetsAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }) : null;
  return (
    <div
      data-testid="overview-ai-usage"
      className={cn("flex h-[140px] flex-col overflow-hidden rounded-[14px] border border-line bg-surface px-4 pt-3.5 pb-4", className)}
    >
      <div className="flex items-center justify-between gap-2">
        <Link href="/dashboard/ai-usage" className="truncate text-[12.5px] text-ink-2 hover:text-ink hover:underline" data-testid="overview-ai-usage-link">
          AI usage this month
        </Link>
        {on && view.state === "exhausted" ? (
          <span className="shrink-0 rounded-full bg-block-soft px-[7px] py-0.5 text-[11.5px] font-semibold text-block-fg">Used up</span>
        ) : on && view.platformPaused ? (
          <span className="shrink-0 rounded-full bg-ask-soft px-[7px] py-0.5 text-[11.5px] font-semibold text-ask-fg">Paused</span>
        ) : null}
      </div>
      {on ? (
        <>
          <div className="mt-0.5 min-h-[34px] text-[26px] font-semibold tracking-[-0.02em] whitespace-nowrap text-ink tabular-nums">
            {formatTokens(view.usedTokens)}
            <small className="ml-1 text-[12px] font-medium tracking-normal text-ink-2">tokens</small>
          </div>
          <UsageBar
            className="mt-auto"
            percent={pct}
            warnAt={INCLUDED_AI_WARN_PERCENT}
            left={<>of {formatTokens(meter?.includedTokens ?? view.includedTokens)}</>}
            right={
              resets ? (
                <span className="whitespace-nowrap">resets {resets}</span>
              ) : (
                // No reset date: a one-time allowance (Solo). What comes after it is the owner's own
                // subscription or key, so the card points there.
                <Link
                  href="/settings/ai-models"
                  className="font-medium whitespace-nowrap text-brand hover:underline"
                  data-testid="overview-ai-usage-add-subscription"
                >
                  Add LLM subscription
                </Link>
              )
            }
          />
        </>
      ) : (
        <>
          <div className="mt-0.5 min-h-[34px] text-[26px] font-semibold tracking-[-0.02em] text-ink-2">Off</div>
          <p className="mt-auto text-[12.5px] text-ink-2">
            {view?.available === false ? (
              "Your agents use your own AI keys."
            ) : (
              <>
                Included AI is off.{" "}
                <Link href="/settings/ai-models" className="font-medium text-brand hover:underline">
                  Open AI models
                </Link>
              </>
            )}
          </p>
        </>
      )}
    </div>
  );
}
