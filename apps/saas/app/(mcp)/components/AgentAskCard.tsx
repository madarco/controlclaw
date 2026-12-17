"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { OrgTemplateNotice } from "@/app/(templates)/components/OrgTemplateNotice";
import type { AgentAskDetails, AgentAskProposal } from "../lib/agent-asks";
import { costLine } from "@/app/(agents)/lib/agent-cost";
export { costLine };

/**
 * The body of a card for an agent's ask about agents or templates (docs/features/mcp.md, "Agents
 * and templates"): create an agent, create several, apply a template.
 *
 * Two kinds of text, kept apart. What the template is and does, the plan and the target come from
 * the console's own data, read when the card is opened (`requests.agentAsk`). The names, notes and
 * the reason are the agent's words, labelled as such and shown as plain text.
 */

type Loaded = { state: "loading" } | { state: "ready"; details: AgentAskDetails } | { state: "error" };

const box = "rounded-[10px] border border-line bg-bg-2";
const head = "text-[11px] font-medium uppercase tracking-[0.04em] text-ink-2";

function Warning({ children, testid }: { children: React.ReactNode; testid: string }) {
  return (
    <div className="flex items-start gap-2 rounded-[10px] border border-block-border bg-block-soft px-3 py-2 text-[12.5px] text-block-fg" data-testid={testid}>
      <AlertTriangle className="mt-px h-4 w-4 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </div>
  );
}

/** "Adds 3 agents: your Team plan has room for 5 more." */
export function planLine(plan: NonNullable<AgentAskDetails["plan"]>, asked: number): string {
  if (plan.blocked) return plan.blocked;
  const adds = `Adds ${plan.adds} ${plan.adds === 1 ? "agent" : "agents"}`;
  const skipped = asked - plan.adds;
  const left = plan.remaining === null ? `your ${plan.planLabel} plan has no limit on agents` : `your ${plan.planLabel} plan has room for ${plan.remaining} more`;
  return `${adds}: ${left}.${skipped > 0 ? ` ${skipped} ${skipped === 1 ? "row" : "rows"} would not be created, for the reason next to ${skipped === 1 ? "it" : "each"}.` : ""}`;
}


export function AgentAskCard({
  requestId,
  proposal,
  reason,
  details,
  onReady,
}: {
  requestId: string;
  proposal: AgentAskProposal;
  reason: string | null;
  /** Demo pages pass what the console would answer; otherwise it is asked for. */
  details?: AgentAskDetails | null;
  /** Told whether what approving would do has been read: Approve is for a card that shows it. */
  onReady?: (ready: boolean) => void;
}) {
  const [loaded, setLoaded] = useState<Loaded>(details ? { state: "ready", details } : details === null ? { state: "error" } : { state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (details !== undefined) return;
    let cancelled = false;
    orpc.requests.agentAsk({ id: requestId }).then(
      (got) => !cancelled && setLoaded({ state: "ready", details: got }),
      () => !cancelled && setLoaded({ state: "error" }),
    );
    return () => {
      cancelled = true;
    };
  }, [requestId, details, attempt]);
  const ready = loaded.state === "ready";
  useEffect(() => onReady?.(ready), [onReady, ready]);
  const retry = () => {
    setLoaded({ state: "loading" });
    setAttempt((n) => n + 1);
  };

  const d = loaded.state === "ready" ? loaded.details : null;
  const template = d?.template ?? null;
  const rows = d?.rows.length ? d.rows : proposal.family === "template_apply" ? [] : proposal.rows.map((r) => ({ name: r.name, slug: r.slug, note: r.note ?? null, problem: null, warning: null }));
  const asked = proposal.family === "template_apply" ? 0 : proposal.rows.length;

  return (
    <div className="mt-3 flex flex-col gap-3" data-testid="agent-ask" data-family={proposal.family}>
      {loaded.state === "loading" ? (
        <p className="flex items-center gap-2 text-[12.5px] text-ink-2" data-testid="agent-ask-loading">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Loading the template…
        </p>
      ) : null}
      {loaded.state === "error" ? (
        <Warning testid="agent-ask-error">
          Couldn’t load what this change does, so you can’t approve it yet.{" "}
          {details === undefined ? (
            <button type="button" onClick={retry} className="font-medium underline underline-offset-[3px]" data-testid="agent-ask-retry">
              Try again
            </button>
          ) : null}
        </Warning>
      ) : null}
      {d && !template ? <Warning testid="agent-ask-gone">The template {proposal.template.name} no longer exists. Approving does nothing. The agent can ask again.</Warning> : null}
      {template?.changed ? (
        <Warning testid="agent-ask-changed">
          The template {template.name} changed after the agent asked. Approving does nothing. The agent must ask again for the current template.
        </Warning>
      ) : null}

      {proposal.family === "template_apply" ? (
        <div className={`${box} px-[14px] py-3 text-[12.5px] text-ink`} data-testid="agent-ask-target">
          <div className={`${head} mb-1.5`}>What approving does</div>
          <p className="[overflow-wrap:anywhere]">
            It asks <span className="font-semibold">{d?.target?.name ?? proposal.target.name}</span>
            {proposal.target.self ? " (the agent that asked)" : ""} what {template?.name ?? proposal.template.name} would change. Approving changes nothing. You then see the preview on that
            agent’s Template card, and Apply there asks for a confirmation code.
          </p>
          {d?.target?.waiting ? (
            <p className="mt-1.5 font-medium text-ask-fg [overflow-wrap:anywhere]" data-testid="agent-ask-replaces">
              {d.target.waiting === "code"
                ? "A preview with a confirmation code is waiting on that agent now. Approving cancels both, and the code that was sent stops working."
                : "A preview is waiting on that agent now. Approving replaces it with this one."}
            </p>
          ) : null}
          {d?.target ? (
            <p className="mt-1.5 text-ink-2 [overflow-wrap:anywhere]">
              {!d.target.exists ? "That agent no longer exists." : d.target.blocked ? d.target.blocked : d.target.current ? `It has the template ${d.target.current} now.` : "It has no template now."}
            </p>
          ) : null}
        </div>
      ) : (
        <div className={`overflow-x-auto ${box}`} data-testid="agent-ask-rows">
          <div className={`${head} border-b border-line px-[14px] py-2`}>
            {asked === 1 ? "The new agent" : `${asked} new agents`} · names and notes written by the agent
          </div>
          <table className="w-full table-fixed text-[12.5px]">
            <thead>
              <tr className="text-left text-[11.5px] text-ink-2">
                <th className="px-[14px] py-1.5 font-medium">Name</th>
                <th className="px-2 py-1.5 font-medium">Subdomain</th>
                <th className="px-2 py-1.5 font-medium">Note</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={i} className="align-top" data-testid="agent-ask-row" data-problem={row.problem ? "yes" : "no"}>
                  <td className="px-[14px] py-1.5 font-mono text-[12px] text-ink [overflow-wrap:anywhere]">{row.name}</td>
                  <td className="px-2 py-1.5 font-mono text-[12px] text-ink [overflow-wrap:anywhere]">{row.slug}</td>
                  <td className="px-2 py-1.5 text-ink [overflow-wrap:anywhere]">
                    {row.note ? <span className="font-mono text-[12px]">{row.note}</span> : <span className="text-ink-2">None</span>}
                    {row.problem ? <span className="mt-0.5 block text-block-fg">Would not be created: {row.problem}</span> : null}
                    {row.warning ? <span className="mt-0.5 block text-ask-fg">{row.warning}</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.some((r) => r.note) ? (
            <p className="border-t border-line px-[14px] py-2 text-[11.5px] leading-snug text-ink-2">A note can end up in the new agent’s instructions: the template decides where it is used.</p>
          ) : null}
        </div>
      )}

      {d?.plan ? (
        <p className={`text-[12.5px] ${d.plan.blocked ? "text-block-fg" : "text-ink"}`} data-testid="agent-ask-plan">
          {planLine(d.plan, asked)}
          {d.plan.running ? " Another batch is still being created. Approve this when it finishes." : ""}
        </p>
      ) : null}
      {d?.plan?.cost && !d.plan.blocked ? (
        <p className="text-[12.5px] text-ink" data-testid="agent-ask-cost">
          {costLine(d.plan.cost, d.plan.adds, d.plan.planLabel)}
        </p>
      ) : null}
      {proposal.family !== "template_apply" && proposal.timeZone ? (
        <p className="text-[12.5px] text-ink-3" data-testid="agent-ask-timezone">
          Time zone: <span className="font-mono text-ink-2">{proposal.timeZone}</span>
        </p>
      ) : null}

      {template ? (
        <div className={`${box} px-[14px] py-3`} data-testid="agent-ask-template">
          <div className={`${head} mb-1.5`}>
            {template.org ? "One of your organization’s templates" : "A ControlClaw template"} · {template.name}
            {template.org ? ` · version ${template.hash.slice(0, 12)}` : ""}
          </div>
          {template.steps.length ? (
            <ol className="list-decimal space-y-0.5 pl-5 text-[12.5px] text-ink">
              {template.steps.map((step) => (
                <li key={step.id} className="[overflow-wrap:anywhere]">
                  {step.title}
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-[12.5px] text-ink-2">This template has no steps.</p>
          )}
          {template.todo.length ? (
            <p className="mt-2 text-[12.5px] text-ink-2 [overflow-wrap:anywhere]">Still to do afterwards: {template.todo.map((t) => t.title).join("; ")}.</p>
          ) : null}
        </div>
      ) : null}
      {template?.runs ? (
        <OrgTemplateNotice runs={template.runs} before="you approve" load={details === undefined ? () => orpc.templates.org.get({ id: template.id }) : undefined} />
      ) : null}

      {reason ? (
        <div className={`${box} px-[14px] py-3`}>
          <div className={`${head} mb-1.5`}>The agent’s reason (written by the agent)</div>
          <pre data-testid="agent-ask-reason" className="max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[12.5px] leading-5 text-ink">
            {reason}
          </pre>
          <p className="mt-2 text-[11.5px] leading-snug text-ink-2">
            A web page, email or document an agent reads can steer it. Approve only if you expected {proposal.agentName} to ask for this.
          </p>
        </div>
      ) : null}
    </div>
  );
}
