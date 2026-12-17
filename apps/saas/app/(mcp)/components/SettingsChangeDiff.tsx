import { ShieldAlert, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  EFFECT_WORD,
  type EgressRuleShape,
  type SettingsChangeProposal,
} from "../lib/settings-change";

/**
 * The body of a `settings_change` card (docs/plans/controlplane-mcp.md §6.4): what the agent asked
 * for, drawn from the stored proposal (never from text the agent wrote), whether it gives the agent
 * more access, and the agent's reason, which is shown as what it is: untrusted text.
 */

type Field = { label: string; before: string | null; after: string | null };

function fields(before: EgressRuleShape | null, after: EgressRuleShape | null): Field[] {
  const value = (r: EgressRuleShape | null, key: keyof EgressRuleShape): string | null => {
    if (!r) return null;
    const v = r[key];
    if (key === "effect") return EFFECT_WORD[String(v)] ?? String(v);
    if (key === "enabled") return v ? "On" : "Off";
    if (v === null || v === undefined || v === "") return key === "matchMethod" ? "Any method" : key === "matchPath" ? "Any path" : key === "matchPort" ? "Any port" : "—";
    return String(v);
  };
  const keys: Array<[keyof EgressRuleShape, string]> = [
    ["effect", "Effect"],
    ["matchDomain", "Host"],
    ["matchMethod", "Method"],
    ["matchPath", "Path"],
    ["matchPort", "Port"],
    ["enabled", "Rule"],
  ];
  return keys.map(([key, label]) => ({ label, before: value(before, key), after: value(after, key) }));
}

export function SettingsChangeDiff({ proposal, reason }: { proposal: SettingsChangeProposal; reason: string | null }) {
  const rows = fields(proposal.before, proposal.after);
  const action = proposal.action === "create" ? "New rule" : proposal.action === "update" ? "Change to a rule" : "Remove a rule";
  return (
    <div className="mt-3 flex flex-col gap-3" data-testid="settings-change">
      <div
        className={cn(
          "flex items-start gap-2 rounded-[10px] border px-3 py-2 text-[12.5px]",
          proposal.widening ? "border-block-border bg-block-soft text-block-fg" : "border-allow-border bg-allow-soft text-allow-fg",
        )}
        data-testid="settings-change-direction"
      >
        {proposal.widening ? <ShieldAlert className="mt-px h-4 w-4 shrink-0" /> : <ShieldCheck className="mt-px h-4 w-4 shrink-0" />}
        <span>
          {proposal.widening
            ? `Gives ${proposal.agentName} more access to the internet than it has now.`
            : `Restricts ${proposal.agentName}. It can reach less after this.`}
        </span>
      </div>

      <div className="overflow-x-auto rounded-[10px] border border-line bg-bg-2">
        <div className="border-b border-line px-[14px] py-2 text-[11px] font-medium uppercase tracking-[0.04em] text-ink-2">
          {action} · internet access · applies to {proposal.agentName} only
        </div>
        <table className="w-full min-w-[320px] text-[12.5px]">
          <thead>
            <tr className="text-left text-[11.5px] text-ink-2">
              <th className="px-[14px] py-1.5 font-medium" />
              {proposal.before ? <th className="px-2 py-1.5 font-medium">Now</th> : null}
              {proposal.after ? <th className="px-2 py-1.5 font-medium">{proposal.before ? "After" : "Rule"}</th> : null}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const changed = proposal.before && proposal.after && row.before !== row.after;
              return (
                <tr key={row.label} className={cn(changed && "bg-ask-soft/60")}>
                  <td className="w-[90px] px-[14px] py-1.5 text-ink-2">{row.label}</td>
                  {proposal.before ? (
                    <td className={cn("px-2 py-1.5 font-mono text-[12px] text-ink [overflow-wrap:anywhere]", (changed || !proposal.after) && "line-through decoration-block-fg/60")}>
                      {row.before}
                    </td>
                  ) : null}
                  {proposal.after ? (
                    <td className={cn("px-2 py-1.5 font-mono text-[12px] text-ink [overflow-wrap:anywhere]", changed && "font-semibold")}>{row.after}</td>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {reason ? (
        <div className="rounded-[10px] border border-line bg-bg-2 px-[14px] py-3">
          <div className="mb-1.5 text-[11px] font-medium uppercase tracking-[0.04em] text-ink-2">
            The agent’s reason (written by the agent)
          </div>
          <pre
            data-testid="settings-change-reason"
            className="max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[12.5px] leading-5 text-ink"
          >
            {reason}
          </pre>
          <p className="mt-2 text-[11.5px] leading-snug text-ink-2">
            A web page, email or document an agent reads can steer it. Approve only if you expected
            this agent to need it.
          </p>
        </div>
      ) : null}
    </div>
  );
}
