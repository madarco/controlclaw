"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import type { SkillAskDetails, SkillAskProposal } from "../lib/skill-asks";

/**
 * The body of a card for an agent's ask about a skill or shared notes (docs/features/mcp.md,
 * "Skills and shared notes"): install one on agents, or remove one.
 *
 * Two kinds of text, kept apart. What the skill or set is, its version, how many files it has and
 * how many can be run, and what each agent has now come from the console's own data, read when the
 * card is opened (`requests.skillAsk`). The reason is the agent's words, labelled as such and shown
 * as plain text.
 */

type Loaded = { state: "loading" } | { state: "ready"; details: SkillAskDetails } | { state: "error" };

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

const CODE: Record<NonNullable<SkillAskDetails["codeHow"]>, string> = {
  code: "Approving asks the agents to get ready. Your firewall then sends you one confirmation code for all of them over your chat channel. You enter it on the page this card opens. Nothing is installed before that.",
  nobody: "Nobody in your organization is approved on a chat channel, so no confirmation code can be sent. Approving installs it as soon as the agents are ready.",
  "firewall-old": "Your firewall’s software can’t send a confirmation code for this yet, so approving won’t install it. Update the firewall first.",
  "firewall-off": "Your firewall isn’t responding, so approving won’t install it. Check it on the Firewall page.",
};

/** "3 files, 1 of which can be run" */
export function filesLine(files: number, runnable: number, kind: "skill" | "notes"): string {
  const count = `${files} ${files === 1 ? "file" : "files"}`;
  if (kind === "notes") return `${count} of Markdown. Notes are read, never run.`;
  if (!runnable) return `${count}, none of which can be run.`;
  return `${count}, ${runnable === files ? (files === 1 ? "which can be run" : "all of which can be run") : `${runnable} of which can be run`} on the agent.`;
}

const HAS = { this: "Has this version", older: "Has an older version", none: "Doesn’t have it" } as const;

export function SkillAskCard({
  requestId,
  proposal,
  reason,
  details,
  onReady,
}: {
  requestId: string;
  proposal: SkillAskProposal;
  reason: string | null;
  /** Demo pages pass what the console would answer; otherwise it is asked for. */
  details?: SkillAskDetails | null;
  /** Told whether what approving would do has been read: Approve is for a card that shows it. */
  onReady?: (ready: boolean) => void;
}) {
  const [loaded, setLoaded] = useState<Loaded>(details ? { state: "ready", details } : details === null ? { state: "error" } : { state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (details !== undefined) return;
    let cancelled = false;
    orpc.requests.skillAsk({ id: requestId }).then(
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
  const item = d?.item ?? null;
  const install = proposal.family === "skill_install";
  const noun = proposal.item.kind === "notes" ? "set of shared notes" : "skill";
  const targets = d?.targets ?? proposal.targets.map((t) => ({ ...t, exists: true, has: "none" as const, hasVersion: null, problem: null }));
  const reached = targets.filter((t) => !t.problem).length;

  return (
    <div className="mt-3 flex flex-col gap-3" data-testid="skill-ask" data-family={proposal.family}>
      {loaded.state === "loading" ? (
        <p className="flex items-center gap-2 text-[12.5px] text-ink-2" data-testid="skill-ask-loading">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Loading the {noun}…
        </p>
      ) : null}
      {loaded.state === "error" ? (
        <Warning testid="skill-ask-error">
          Couldn’t load what this change does, so you can’t approve it yet.{" "}
          {details === undefined ? (
            <button type="button" onClick={retry} className="font-medium underline underline-offset-[3px]" data-testid="skill-ask-retry">
              Try again
            </button>
          ) : null}
        </Warning>
      ) : null}
      {d && !item ? <Warning testid="skill-ask-gone">The {noun} {proposal.item.title} no longer exists. Approving does nothing. The agent can ask again.</Warning> : null}
      {item?.changed ? (
        <Warning testid="skill-ask-changed">
          The {noun} {item.title} changed after the agent asked: it asked about version {proposal.item.version}, and it’s now version {item.version}. Approving does nothing. The agent must ask
          again for the current version.
        </Warning>
      ) : null}

      {item ? (
        <div className={`${box} px-[14px] py-3 text-[12.5px] text-ink`} data-testid="skill-ask-item">
          <div className={`${head} mb-1.5`}>
            {item.kind === "notes" ? "One of your organization’s sets of shared notes" : "One of your organization’s skills"} · from ControlClaw
          </div>
          <p className="[overflow-wrap:anywhere]">
            <a href={`/dashboard/${item.kind === "notes" ? "notes" : "skills"}/${item.id}`} className="font-semibold underline underline-offset-[3px]">
              {item.title}
            </a>{" "}
            <span className="font-mono text-[12px] text-ink-2">{item.name}</span> · version {item.version}
          </p>
          {item.description ? <p className="mt-1 text-ink-2 [overflow-wrap:anywhere]">{item.description}</p> : null}
          <p className="mt-1.5 [overflow-wrap:anywhere]" data-testid="skill-ask-files">
            {filesLine(item.files, item.runnable, item.kind)}
          </p>
          {install && item.settings.length ? (
            <p className="mt-1.5 text-ask-fg [overflow-wrap:anywhere]" data-testid="skill-ask-settings">
              Its setup also changes ControlClaw settings on each agent: {item.settings.join("; ")}. Approving confirms those for these agents.
            </p>
          ) : null}
        </div>
      ) : null}

      <div className={`overflow-x-auto ${box}`} data-testid="skill-ask-targets">
        <div className={`${head} border-b border-line px-[14px] py-2`}>
          {install ? "Install it on" : "Remove it from"} {targets.length === 1 ? "this agent" : `these ${targets.length} agents`}
        </div>
        <ul className="divide-y divide-line text-[12.5px]">
          {targets.map((t) => (
            <li key={t.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 px-[14px] py-1.5" data-testid="skill-ask-target" data-problem={t.problem ? "yes" : "no"}>
              <span className="min-w-0 font-medium text-ink [overflow-wrap:anywhere]">
                {t.name}
                {t.self ? <span className="font-normal text-ink-2"> (the agent that asked)</span> : null}
              </span>
              <span className={t.problem ? "text-block-fg" : "text-ink-2"}>
                {t.problem ?? (d ? `${HAS[t.has]}${t.has === "older" && t.hasVersion ? ` (version ${t.hasVersion})` : ""}` : "")}
              </span>
            </li>
          ))}
        </ul>
        {d && targets.some((t) => t.problem) ? (
          <p className="border-t border-line px-[14px] py-2 text-[11.5px] leading-snug text-ink-2" data-testid="skill-ask-reached">
            {reached ? `Approving reaches ${reached} of ${targets.length}.` : "Approving would reach none of them."}
            {reached && reached < targets.length ? " The others are left out." : ""}
          </p>
        ) : null}
      </div>

      {d ? (
        <p className="text-[12.5px] text-ink [overflow-wrap:anywhere]" data-testid="skill-ask-next">
          {install ? (d.codeHow ? CODE[d.codeHow] : "An owner or admin approves this.") : `Approving removes it from ${targets.length === 1 ? "that agent" : "those agents"} at once. No confirmation code is needed because it only removes something. A copy an agent changed stays in place.`}
        </p>
      ) : null}

      {reason ? (
        <div className={`${box} px-[14px] py-3`}>
          <div className={`${head} mb-1.5`}>The agent’s reason (written by the agent)</div>
          <pre data-testid="skill-ask-reason" className="max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[12.5px] leading-5 text-ink">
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
