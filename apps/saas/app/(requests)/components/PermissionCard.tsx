"use client";

import { useEffect, useState } from "react";
import {
  AlertCircle,
  Bot,
  Check,
  Clock,
  Cpu,
  Database,
  DollarSign,
  Puzzle,
  Shield,
  ShieldCheck,
  Mail,
  SlidersHorizontal,
  Terminal,
  Plug,
  Trash2,
  Video,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import { cn } from "@/lib/utils";
import { AGENT_AUTHORED_KINDS, type PermissionRequestListItem } from "../lib/requests.schema";
import { SettingsChangeDiff } from "@/app/(mcp)/components/SettingsChangeDiff";
import type { SettingsChangeProposal } from "@/app/(mcp)/lib/settings-change";
import { AgentAskCard } from "@/app/(mcp)/components/AgentAskCard";
import { SkillAskCard } from "@/app/(mcp)/components/SkillAskCard";
import { isSkillAsk, type SkillAskDetails } from "@/app/(mcp)/lib/skill-asks";
import { isAgentAsk, type AgentAskDetails } from "@/app/(mcp)/lib/agent-asks";
import { isCatalogAsk } from "@/app/(mcp)/lib/catalog-asks";
import { CatalogAskCard } from "@/app/(mcp)/components/CatalogAskCard";
import type { ConfirmPreview } from "@/lib/tools/types";
import type { RulesPending } from "@/app/(security)/components/useRulesChange";
import { EMAIL_MAILBOX_KEY } from "../lib/requests.schema";
import { AutoAlwaysAllowPanel, useAutoAlwaysAllow } from "./AutoAlwaysAllow";
import { EmailAlwaysAllowButton, EmailAlwaysAllowPanel, emailTargetOf, mailboxText, useEmailAlwaysAllow } from "./EmailAlwaysAllow";

const KIND_META: Record<string, { Icon: typeof DollarSign; label: string }> = {
  payment: { Icon: DollarSign, label: "Payment" },
  delete: { Icon: Trash2, label: "Delete" },
  access: { Icon: Database, label: "Outbound call" },
  email_recipient: { Icon: Mail, label: "New email recipient" },
  app_call: { Icon: Plug, label: "Integration action" },
  exec: { Icon: Terminal, label: "Shell command" },
  plugin: { Icon: Puzzle, label: "Plugin action" },
  system: { Icon: Cpu, label: "System agent" },
  settings_change: { Icon: SlidersHorizontal, label: "Settings change" },
  meeting_request: { Icon: Video, label: "Asked in a meeting" },
};

const REASON_KEY = "The agent's reason (written by the agent)";

/** The icon and the word for a request's kind; `CompactPermissionCard` uses them too. */
export function metaFor(kind: string) {
  return KIND_META[kind] ?? { Icon: AlertCircle, label: kind };
}

export function expiresIn(expiresAt: string | null, now = Date.now()): string | null {
  if (!expiresAt) return null;
  const ms = new Date(expiresAt).getTime() - now;
  if (ms <= 0) return "expired";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `expires in ${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `expires in ${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `expires in ${h}h`;
  return `expires in ${Math.floor(h / 24)}d`;
}

const CLOCK_TICK_MS = 30_000;

interface PermissionCardProps {
  request: PermissionRequestListItem;
  /** `alwaysAllow`: an email recipient approved by "Always allow", listed for good with its code. */
  onResolve: (id: string, decision: "approved" | "denied", opts?: { alwaysAllow?: boolean }) => Promise<void> | void;
  /** When set, shows "Always allow": approve and add an allow rule for this exact request. */
  onAlwaysAllow?: (id: string) => Promise<void> | void;
  /** False for a member: the request is shown, but deciding it is owner/admin work. */
  canResolve?: boolean;
  /** Demo pages only: what the console would answer about an agent's ask (null: it could not be read). */
  askDetails?: AgentAskDetails | null;
  /** The same for an ask about a skill or shared notes. */
  skillAskDetails?: SkillAskDetails | null;
  /** Demo pages only: what a console tool an agent asked for would do (null: nothing to say). */
  catalogPreview?: ConfirmPreview | null;
  /** Demo pages only: "Always allow" on a new email recipient, without a firewall. */
  emailDemo?: { pending?: RulesPending; error?: string };
  /** The firewall keeps the Auto approve rules: "Always allow" proposes the rule to it and asks for its code. */
  autoOnFirewall?: boolean;
  /** Demo pages only: that code, without a firewall. */
  autoDemo?: { pending?: RulesPending; error?: string };
}

export function PermissionCard({ request, onResolve, onAlwaysAllow, canResolve = true, askDetails, skillAskDetails, catalogPreview, emailDemo, autoOnFirewall, autoDemo }: PermissionCardProps) {
  const { Icon, label } = metaFor(request.kind);
  const danger = request.kind === "delete";
  // Text the agent wrote (a command line, a plugin's summary): shown verbatim, never interpreted.
  const agentText = AGENT_AUTHORED_KINDS.has(request.kind);
  // An agent asking to change its own settings (agent MCP): the diff comes from the stored proposal.
  // An agent asking for a new agent or for a template to be applied: drawn from the console's own data.
  const ask = request.kind === "settings_change" && isAgentAsk(request.proposal) ? request.proposal : null;
  // An agent asking for a skill or shared notes to be installed or removed: the same, with its own card.
  const skillAsk = request.kind === "settings_change" && isSkillAsk(request.proposal) ? request.proposal : null;
  // An agent asking to run one console tool (docs/plans/mcp-parity.md): the tool's own words and preview.
  const catalogAsk = request.kind === "settings_change" && isCatalogAsk(request.proposal) ? request.proposal : null;
  const settingsChange = request.kind === "settings_change" && request.proposal && !ask && !skillAsk && !catalogAsk ? (request.proposal as unknown as SettingsChangeProposal) : null;
  const fromAgent = !!settingsChange || !!ask || !!skillAsk || !!catalogAsk;
  const reason = fromAgent ? (request.detail.find(([k]) => k === REASON_KEY)?.[1] ?? null) : null;
  // A new email recipient: "Always allow" lists them for the mailbox, with a code (EmailAlwaysAllow).
  const emailTarget = request.kind === "email_recipient" ? emailTargetOf(request.detail) : null;
  const always = useEmailAlwaysAllow({ target: emailTarget, onApproved: () => onResolve(request.id, "approved", { alwaysAllow: true }), demo: emailDemo });
  // Any other request, where the firewall keeps the Auto approve rules: the rule waits for its code first.
  const autoAlways = useAutoAlwaysAllow({ requestId: request.id, onApproved: () => onResolve(request.id, "approved"), demo: autoDemo });
  const detail = fromAgent
    ? request.detail.filter(([k]) => k !== REASON_KEY)
    : emailTarget
      ? request.detail.map(([k, v]): [string, string] => (k === EMAIL_MAILBOX_KEY ? ["From", mailboxText(v)] : [k, v]))
      : request.detail;
  const [pending, setPending] = useState<"approved" | "denied" | "always" | null>(null);
  // An agent's ask is approved from a card that shows what approving does: not while that is
  // being read, and not when it could not be read. Denying needs neither.
  const [askReady, setAskReady] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!request.expiresAt) return;
    const t = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(t);
  }, [request.expiresAt]);

  const handle = async (decision: "approved" | "denied" | "always") => {
    if (pending) return;
    setPending(decision);
    try {
      if (decision === "always" && autoOnFirewall) await autoAlways.start();
      else if (decision === "always") await onAlwaysAllow?.(request.id);
      else await onResolve(request.id, decision);
    } finally {
      setPending(null);
    }
  };

  const agentLabel = request.vmName ?? (request.vmId ? `vm-${request.vmId.slice(-6)}` : "agent");
  // A box raised it (its own id for it is `externalId`) and no person did: the agent asked.
  const requesterLabel = agentText || fromAgent || (request.externalId && !request.actorName) ? "the agent" : (request.actorName ?? "system");
  const expires = expiresIn(request.expiresAt, now);

  return (
    <div
      data-testid="permission-card"
      data-kind={request.kind}
      className={cn("mb-3 rounded-[14px] border bg-surface p-[18px]", danger ? "border-ask-border" : "border-line")}
    >
      <div className="flex items-start gap-3">
        <div
          className={cn(
            "grid h-10 w-10 shrink-0 place-items-center rounded-[10px]",
            danger ? "bg-block-soft text-block-fg" : "bg-ask-soft text-ask-fg",
          )}
        >
          <Icon className="h-[18px] w-[18px]" />
        </div>
        <div className="min-w-0 flex-1">
          {agentText ? (
            <div className="text-[14.5px] font-semibold text-ink">{label}</div>
          ) : (
            <div className="text-[14.5px] font-semibold text-ink break-words">{request.title}</div>
          )}
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-ink-2">
            <span className="inline-flex items-center gap-1 text-brand">
              <Bot className="h-3 w-3" />
              {agentLabel}
            </span>
            <span aria-hidden="true">·</span>
            <span>requested by {requesterLabel}</span>
            <span aria-hidden="true">·</span>
            <RelativeTime date={request.createdAt} />
          </div>
        </div>
        <span className="inline-flex h-[26px] items-center gap-1.5 rounded-full border border-ask-border bg-ask-soft px-[10px] text-[11.5px] font-semibold text-ask-fg">
          <span className="h-[6px] w-[6px] rounded-full bg-current" />
          Needs approval
        </span>
      </div>

      {agentText && (
        <div className="mt-3 rounded-[10px] border border-line bg-bg-2 px-[14px] py-3">
          <div className="mb-1.5 text-[11px] font-medium uppercase tracking-[0.04em] text-ink-2">
            What the agent wants to run
          </div>
          <pre
            data-testid="request-agent-text"
            className="max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-[12.5px] leading-5 text-ink"
          >
            {request.title}
          </pre>
        </div>
      )}

      {settingsChange ? <SettingsChangeDiff proposal={settingsChange} reason={reason} /> : null}
      {ask ? <AgentAskCard requestId={request.id} proposal={ask} reason={reason} details={askDetails} onReady={setAskReady} /> : null}
      {catalogAsk ? <CatalogAskCard proposal={catalogAsk} reason={reason} preview={catalogPreview} onReady={setAskReady} /> : null}
      {skillAsk ? <SkillAskCard requestId={request.id} proposal={skillAsk} reason={reason} details={skillAskDetails} onReady={setAskReady} /> : null}

      {detail.length > 0 && !fromAgent && (
        <dl className="mt-3 grid grid-cols-1 gap-1.5 rounded-[10px] border border-line bg-bg-2 px-[14px] py-3 text-[12.5px]">
          {detail.map(([k, v], i) => (
            <div key={i} className="flex gap-3">
              <dt className="w-[110px] shrink-0 text-ink-2">{k}</dt>
              <dd className={cn("min-w-0 flex-1 truncate text-ink", agentText && "font-mono text-[12px]")}>{v}</dd>
            </div>
          ))}
        </dl>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {request.rule && (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-bg-2 px-[10px] py-[3px] text-[11.5px] text-ink-2">
            <Shield className="h-3 w-3" />
            {request.rule}
          </span>
        )}
        <div className="flex-1" />
        {expires && (
          <span className="inline-flex items-center gap-1.5 text-[12px] text-ask-fg" data-testid="request-expires">
            <Clock className="h-3 w-3" />
            {expires}
          </span>
        )}
        {!canResolve ? (
          <span className="text-[12px] text-ink-2" data-testid="request-read-only">
            Waiting for an owner or admin
          </span>
        ) : (
        <>
        <Button
          type="button"
          variant="outline-surface"
          size="sm"
          className="h-8 gap-1.5 px-3"
          disabled={pending !== null || always.busy || autoAlways.busy}
          onClick={() => handle("denied")}
        >
          <X className="h-3.5 w-3.5" />
          Deny
        </Button>
        {/* An email recipient is listed with a code (EmailAlwaysAllow); an agent's settings change and a request from a meeting never get a standing rule. Nor does an app call: always allowing one is an Apps rule, which the firewall changes only with its code. */}
        {onAlwaysAllow && emailTarget && !always.change.pending && (
          <EmailAlwaysAllowButton busy={pending !== null || always.busy} onClick={() => void always.start()} />
        )}
        {onAlwaysAllow && !fromAgent && request.kind !== "email_recipient" && request.kind !== "meeting_request" && request.kind !== "app_call" && !autoAlways.change.pending && (
          <Button
            type="button"
            variant="outline-surface"
            size="sm"
            className="h-8 gap-1.5 px-3"
            disabled={pending !== null || autoAlways.busy}
            onClick={() => handle("always")}
            title={autoOnFirewall ? "Add a rule that allows this exact request for this agent, then approve. Your firewall sends a code first." : "Approve and add a rule that allows this exact request for this agent"}
            data-testid="request-always-allow"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            Always allow
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          className="h-8 gap-1.5 bg-allow px-3 text-white hover:bg-allow/90 hover:text-white"
          disabled={pending !== null || always.busy || autoAlways.busy || ((!!ask || !!skillAsk || !!catalogAsk) && !askReady)}
          title={(ask || skillAsk || catalogAsk) && !askReady ? "Loading what approving would do…" : undefined}
          onClick={() => handle("approved")}
          data-testid="request-approve"
        >
          <Check className="h-3.5 w-3.5" />
          {ask?.family === "template_apply" ? "Approve and preview" : skillAsk?.family === "skill_install" ? "Approve and get ready" : "Approve"}
        </Button>
        </>
        )}
      </div>
      {request.kind === "email_recipient" && canResolve ? (
        <p className="mt-2 break-words text-[12.5px] text-ink-2" data-testid="request-email-note">
          {emailTarget && onAlwaysAllow
            ? `Approve lets the agent email ${emailTarget.recipient} for 30 minutes. Always allow lets ${mailboxText(emailTarget.mailbox)} email them from now on. Your firewall first sends a code to your approved people.`
            : "Approve lets the agent email them for 30 minutes. To always allow them, add them under Email in Security rules."}
        </p>
      ) : null}
      {emailTarget ? <EmailAlwaysAllowPanel requestId={request.id} target={emailTarget} change={always.change} /> : null}
      {autoOnFirewall && !emailTarget ? <AutoAlwaysAllowPanel requestId={request.id} change={autoAlways.change} /> : null}
    </div>
  );
}
