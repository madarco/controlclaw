import { Activity, AlertTriangle, Check, Slash, UserCheck } from "lucide-react";
import { AUDIT_STATUS_LABEL, auditVerdict } from "@/app/(activity)/lib/activity.schema";
import { deriveRow as deriveActivityRow } from "@/app/(activity)/lib/derive";
import { cn } from "@/lib/utils";
import { RelativeTime } from "./RelativeTime";

export interface ActivityFeedItem {
  id: string;
  type: string;
  payload: unknown;
  createdAt: Date | string;
}

interface ActivityFeedProps {
  items: ActivityFeedItem[];
  emptyMessage?: string;
  /**
   * The Overview rail's rows (the design's `rl-act`): time, verdict and "agent → what" on one
   * line, no column for the agent and no padding of their own, for a narrow card.
   */
  compact?: boolean;
}

/** `block` is a refusal; `error` is an operation of ours that failed, shown as "failed". */
type Verdict = "allow" | "ask" | "block" | "error" | null;
type Source = "agent" | "system" | "user";

type Message =
  /** `bare`: the verb is a whole sentence, so no subject is filled in ("… an agent"). */
  | { kind: "text"; verb: string; subject: string | null; bare?: boolean }
  | { kind: "code"; code: string };

interface DerivedRow {
  verdict: Verdict;
  source: Source;
  message: Message;
  agent: string | null;
}

/** The second factor, in the reader's words. Mirrors `(activity)/lib/derive.ts`. */
const SECOND_FACTOR_LABEL: Record<string, string> = {
  totp: "a code from an authenticator app",
  backup_code: "a backup code",
  otp: "a one-time code",
  passkey: "a passkey, which counts as both steps",
};

/** Exported for its test. */
export function deriveRow(type: string, payload: unknown): DerivedRow {
  const p = (payload ?? {}) as Record<string, unknown>;
  const name = typeof p.name === "string" ? p.name : null;
  const title = typeof p.title === "string" ? p.title : null;
  const vmId = typeof p.vmId === "string" ? p.vmId : null;
  const subject = title ?? name ?? (vmId ? vmId.slice(0, 8) : null);
  // Fields the (iam) events carry instead of an agent name.
  const email = typeof p.email === "string" ? p.email : null;
  const role = typeof p.role === "string" ? p.role : null;
  const to = typeof p.to === "string" ? p.to : null;
  const agent = name ?? null;

  const text = (verdict: Verdict, source: Source, verb: string): DerivedRow => ({
    verdict,
    source,
    message: { kind: "text", verb, subject },
    agent,
  });

  switch (type) {
    // A network row from the org proxy (agent_activity), mapped by the Overview page.
    case "egress": {
      const status = typeof p.status === "string" ? p.status : "allowed";
      const summary = typeof p.summary === "string" ? p.summary : "request";
      const code = typeof p.statusCode === "number" ? ` → ${p.statusCode}` : "";
      return {
        verdict: status === "blocked" ? "block" : status === "asked" ? "ask" : "allow",
        source: "agent",
        message: { kind: "code", code: `${summary}${code}` },
        agent,
      };
    }
    // A tool call or run from the box's audit ledger (agent_activity), mapped by the Overview page.
    case "tool":
    case "run": {
      const status = typeof p.status === "string" ? p.status : "started";
      const verdict: Verdict = auditVerdict(status);
      const label = AUDIT_STATUS_LABEL[status] ?? status;
      const what = type === "run" ? "agent run" : typeof p.toolName === "string" && p.toolName ? p.toolName : "tool";
      return { verdict, source: "agent", message: { kind: "code", code: `${what} · ${label}` }, agent };
    }
    case "vm.start":
      return text("allow", "agent", "Started");
    case "firewall.command": {
      const action = typeof p.action === "string" ? p.action : "command";
      return { verdict: null, source: "user", message: { kind: "text", verb: `Requested firewall ${action} on`, subject }, agent };
    }
    case "firewall.result": {
      const action = typeof p.action === "string" ? p.action : "command";
      const ok = p.ok === true;
      return {
        verdict: ok ? "allow" : "error",
        source: "system",
        message: { kind: "text", verb: ok ? `Firewall ${action} done on` : `Firewall ${action} failed on`, subject },
        agent,
      };
    }
    case "vm.create":
      return text("allow", "system", "Created");
    case "vm.ready":
      return text("allow", "system", "Ready");
    case "vm.resumed":
      return text("allow", "agent", "Resumed");
    case "vm.restart":
      return text("allow", "agent", "Restarted");
    case "vm.hard_reboot":
      return text(null, "user", "Hard rebooted");
    case "firewall.server":
      return {
        verdict: null,
        source: "user",
        message: { kind: "text", verb: p.action === "hard_reboot" ? "Hard rebooted the firewall server" : "Recovered the firewall server", subject: null },
        agent,
      };
    case "brain.hard_reboot":
      return { verdict: null, source: "user", message: { kind: "text", verb: "Hard rebooted the brain", subject: null }, agent };
    case "vm.stop":
      return text("ask", "agent", "Paused");
    case "vm.paused":
      return text("ask", "agent", "Paused server for");
    case "vm.delete":
      return text("block", "user", "Deleted");
    case "vm.resize.started":
      return text(null, "user", "Resizing");
    case "vm.resize.done":
      return text("allow", "system", "Resized");
    case "vm.resize.failed":
      return text("error", "system", "Couldn’t resize");
    case "permission.created":
      return text("ask", "agent", "Needs approval:");
    case "permission.approved":
      return text("allow", "system", "Approved");
    case "permission.denied":
      return text("block", "system", "Blocked");
    case "permission.expired":
      return text("ask", "system", "Expired unanswered:");
    case "channel.proposed": {
      const summary = typeof p.summary === "string" ? p.summary : "channel change";
      return { verdict: null, source: "user", message: { kind: "text", verb: `${summary} requested on`, subject }, agent };
    }
    case "channel.applied": {
      const summary = typeof p.summary === "string" ? p.summary : "channel change";
      return { verdict: "allow", source: p.tofu === true ? "system" : "user", message: { kind: "text", verb: `${summary} on`, subject }, agent };
    }
    case "channel.failed": {
      const summary = typeof p.summary === "string" ? p.summary : "channel change";
      return { verdict: "error", source: "system", message: { kind: "text", verb: `${summary} failed on`, subject }, agent };
    }
    case "channel.cancelled": {
      const summary = typeof p.summary === "string" ? p.summary : "channel change";
      return { verdict: null, source: "user", message: { kind: "text", verb: `${summary} cancelled on`, subject }, agent };
    }
    case "channel.orphaned": {
      const summary = typeof p.summary === "string" ? p.summary : "A channel";
      return { verdict: "error", source: "system", message: { kind: "text", verb: `${summary} lost the firewall that stored its token`, subject: null }, agent };
    }
    case "llm.proposed": {
      const summary = typeof p.summary === "string" ? p.summary : "model provider change";
      return { verdict: null, source: "user", message: { kind: "text", verb: `${summary} requested`, subject: null, bare: true }, agent };
    }
    case "llm.applied": {
      const summary = typeof p.summary === "string" ? p.summary : "model provider change";
      return { verdict: "allow", source: p.tofu === true ? "system" : "user", message: { kind: "text", verb: summary, subject: null, bare: true }, agent };
    }
    case "llm.failed": {
      const summary = typeof p.summary === "string" ? p.summary : "model provider change";
      return { verdict: "error", source: "system", message: { kind: "text", verb: `${summary} failed`, subject: null, bare: true }, agent };
    }
    case "llm.cancelled": {
      const summary = typeof p.summary === "string" ? p.summary : "model provider change";
      return { verdict: null, source: "user", message: { kind: "text", verb: `${summary} cancelled`, subject: null, bare: true }, agent };
    }
    case "llm.synced": {
      const summary = typeof p.summary === "string" ? p.summary : "Model updated to match the agent";
      return { verdict: null, source: "system", message: { kind: "text", verb: summary, subject: null, bare: true }, agent };
    }
    case "tailscale.proposed": {
      const summary = typeof p.summary === "string" ? p.summary : "Tailscale change";
      return { verdict: null, source: "user", message: { kind: "text", verb: `${summary} requested`, subject: null }, agent };
    }
    case "tailscale.joined":
    case "tailscale.left": {
      const summary = typeof p.summary === "string" ? p.summary : "Tailscale change";
      return { verdict: "allow", source: p.tofu === true ? "system" : "user", message: { kind: "text", verb: summary, subject: null }, agent };
    }
    case "tailscale.failed": {
      const summary = typeof p.summary === "string" ? p.summary : "Tailscale change";
      return { verdict: "error", source: "system", message: { kind: "text", verb: `${summary} failed`, subject: null }, agent };
    }
    case "tailscale.cancelled": {
      const summary = typeof p.summary === "string" ? p.summary : "Tailscale change";
      return { verdict: null, source: "user", message: { kind: "text", verb: `${summary} cancelled`, subject: null }, agent };
    }
    // Agents connected to the organization's brain (app/(brain)). The summary names the agent.
    case "brain.connect.proposed": {
      const summary = typeof p.summary === "string" ? p.summary : "brain connection";
      return { verdict: null, source: "user", message: { kind: "text", verb: `${summary} requested`, subject: null }, agent };
    }
    case "brain.connected": {
      const summary = typeof p.summary === "string" ? p.summary : "Connected to the brain";
      return { verdict: "allow", source: p.tofu === true ? "system" : "user", message: { kind: "text", verb: summary, subject: null }, agent };
    }
    case "brain.connect.failed": {
      const summary = typeof p.summary === "string" ? p.summary : "brain connection";
      return { verdict: "error", source: "system", message: { kind: "text", verb: `${summary} failed`, subject: null }, agent };
    }
    case "brain.connect.cancelled": {
      const summary = typeof p.summary === "string" ? p.summary : "brain connection";
      return { verdict: null, source: "user", message: { kind: "text", verb: `${summary} cancelled`, subject: null }, agent };
    }
    case "brain.disconnected":
      return { verdict: null, source: "user", message: { kind: "text", verb: "Disconnected from the brain", subject: null }, agent };
    // Paired devices (app/(mac)): the OpenClaw Mac app being let in, or cut off. The summary already
    // names the device and which way the change goes, so it is printed as it is.
    case "device.proposed": {
      const summary = typeof p.summary === "string" ? p.summary : "device change";
      return { verdict: null, source: "user", message: { kind: "text", verb: `${summary} requested`, subject: null }, agent };
    }
    case "device.applied": {
      const summary = typeof p.summary === "string" ? p.summary : "device change";
      // Only an approve widens access; a refuse or a remove takes it away and reads as neutral.
      return { verdict: p.kind === "approve" ? "allow" : null, source: p.tofu === true ? "system" : "user", message: { kind: "text", verb: summary, subject: null }, agent };
    }
    case "device.failed": {
      const summary = typeof p.summary === "string" ? p.summary : "device change";
      return { verdict: "error", source: "system", message: { kind: "text", verb: `${summary} failed`, subject: null }, agent };
    }
    case "device.cancelled": {
      const summary = typeof p.summary === "string" ? p.summary : "device change";
      return { verdict: null, source: "user", message: { kind: "text", verb: `${summary} cancelled`, subject: null }, agent };
    }
    // Membership and organization changes (app/(iam)) — no agent, the subject is the person or
    // the organization the change was about.
    case "iam.organization.created":
      return { verdict: "allow", source: "user", message: { kind: "text", verb: "Created organization", subject }, agent: null };
    case "iam.organization.renamed":
      return { verdict: null, source: "user", message: { kind: "text", verb: "Renamed the organization to", subject: to }, agent: null };
    case "iam.member.added":
      return { verdict: "allow", source: "user", message: { kind: "text", verb: "Joined as", subject: role }, agent: null };
    case "iam.member.removed":
      return { verdict: "block", source: "user", message: { kind: "text", verb: "Removed a member", subject: null }, agent: null };
    case "iam.member.role_changed":
      return { verdict: null, source: "user", message: { kind: "text", verb: "Changed a member’s role to", subject: to }, agent: null };
    case "iam.invitation.sent":
      return { verdict: null, source: "user", message: { kind: "text", verb: "Invited", subject: email }, agent: null };
    case "iam.invitation.revoked":
      return { verdict: "block", source: "user", message: { kind: "text", verb: "Revoked the invitation to", subject: email }, agent: null };
    /**
     * Two-step sign-in (T-91). The Activity page derives these separately in
     * `(activity)/lib/derive.ts`; this feed has its own switch, so both have to be taught.
     */
    case "iam.sign_in": {
      const second = typeof p.secondFactor === "string" ? p.secondFactor : null;
      if (second) return { verdict: "allow", source: "user", message: { kind: "text", verb: "Signed in with", subject: SECOND_FACTOR_LABEL[second] ?? second }, agent: null };
      // An account that HAS two-factor but got in without it is the shape of a path that slipped
      // past the challenge, so it must not read like an ordinary sign-in.
      const guarded = p.twoFactorEnabled === true;
      return {
        verdict: guarded ? "ask" : null,
        source: "user",
        message: { kind: "text", verb: guarded ? "Signed in with no second factor" : "Signed in", subject: null },
        agent: null,
      };
    }
    case "iam.two_factor.enabled":
      return { verdict: "allow", source: "user", message: { kind: "text", verb: "Turned on two-step sign-in", subject: null }, agent: null };
    case "iam.sign_ins_removed":
      return { verdict: "ask", source: "user", message: { kind: "text", verb: "Confirmed their address, removing the other ways in", subject: null }, agent: null };
    case "iam.password.changed":
      return {
        verdict: null,
        source: "user",
        message: { kind: "text", verb: p.change === "set" ? "Set a password" : p.change === "reset" ? "Reset their password" : "Changed their password", subject: null },
        agent: null,
      };
    case "iam.two_factor.disabled":
      return { verdict: "ask", source: "user", message: { kind: "text", verb: "Turned off two-step sign-in", subject: null }, agent: null };
    case "iam.two_factor.backup_codes_regenerated":
      return { verdict: null, source: "user", message: { kind: "text", verb: "Replaced their backup codes", subject: null }, agent: null };
    case "iam.two_factor.required":
      return { verdict: "allow", source: "user", message: { kind: "text", verb: "Required two-step sign-in for everyone", subject: null }, agent: null };
    case "iam.two_factor.not_required":
      return { verdict: "ask", source: "user", message: { kind: "text", verb: "Stopped requiring two-step sign-in", subject: null }, agent: null };
    case "inbound.channel.enabled":
      return text("allow", "system", "Enabled channel");
    case "inbound.channel.disabled":
      return text("ask", "system", "Disabled channel");
    default: {
      // Not worded here: the Activity page's wording (`(activity)/lib/derive.ts`) knows many more
      // events, and a sentence from there is better than the event's raw name.
      const full = deriveActivityRow({ id: "", type, payload, createdAt: new Date(0), vmName: null });
      // An event nobody has worded comes back as its own name, with "(through …)" after it when it came over MCP.
      if (full.message && full.message !== type && !full.message.startsWith(`${type} (`))
        return { verdict: full.verdict, source: full.source === "user" || full.source === "agent" ? full.source : "system", message: { kind: "text", verb: full.message, subject: null, bare: true }, agent };
      return {
        verdict: type.endsWith(".error") || type.endsWith(".failed") ? "error" : null,
        source: "system",
        message: { kind: "code", code: type },
        agent,
      };
    }
  }
}

const VERDICT_CLASSES: Record<Exclude<Verdict, null>, string> = {
  allow: "bg-allow-soft text-allow-fg",
  ask: "bg-ask-soft text-ask-fg",
  block: "bg-block-soft text-block-fg",
  // Outlined rather than filled: a failure of ours, not a refusal by the firewall.
  error: "border border-block/40 bg-transparent text-block-fg",
};

const VERDICT_WORD: Record<Exclude<Verdict, null>, string> = { allow: "allow", ask: "ask", block: "block", error: "failed" };

export function VerdictPill({ verdict }: { verdict: Verdict }) {
  if (!verdict) {
    return (
      <span className="inline-flex h-[22px] items-center gap-1 rounded-[7px] bg-bg-2 px-2 text-[11.5px] font-semibold text-ink-2">
        <Activity className="h-3 w-3" />
        info
      </span>
    );
  }
  const Icon = verdict === "allow" ? Check : verdict === "block" ? Slash : verdict === "error" ? AlertTriangle : UserCheck;
  return (
    <span
      className={cn(
        "inline-flex h-[22px] items-center gap-1 rounded-[7px] px-2 text-[11.5px] font-semibold",
        VERDICT_CLASSES[verdict],
      )}
    >
      <Icon className="h-3 w-3" />
      {VERDICT_WORD[verdict]}
    </span>
  );
}

function MessageText({ message }: { message: Message }) {
  if (message.kind === "code") {
    return (
      <code className="rounded-[5px] bg-bg-2 px-1.5 py-0.5 font-mono text-[12px] text-ink">
        {message.code}
      </code>
    );
  }
  if (!message.subject) return message.bare ? <>{message.verb}</> : <>{message.verb} an agent</>;
  return (
    <>
      {message.verb} <b className="font-semibold text-ink">{message.subject}</b>
    </>
  );
}

export function ActivityFeed({ items, emptyMessage, compact }: ActivityFeedProps) {
  if (items.length === 0 && compact) return <p className="py-2 text-[13px] text-ink-2">{emptyMessage ?? "No activity yet."}</p>;
  if (items.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center px-4 py-14 text-center text-[13px] text-ink-2">
        <div className="mb-3 grid h-12 w-12 place-items-center rounded-[14px] bg-bg-2 text-ink-2">
          <Activity className="h-5 w-5" />
        </div>
        {emptyMessage ?? "No activity yet."}
      </div>
    );
  }

  if (compact) {
    return (
      <div className="flex flex-col" data-testid="activity-feed-compact">
        {items.map((item) => {
          const row = deriveRow(item.type, item.payload);
          return (
            <div
              key={item.id}
              className="grid grid-cols-[auto_auto_minmax(0,1fr)] items-center gap-2 border-line py-2 text-[12.5px] first:pt-0.5 [&:not(:first-child)]:border-t"
            >
              <RelativeTime date={item.createdAt} className="font-mono text-[11px] whitespace-nowrap text-ink-2" />
              <VerdictPill verdict={row.verdict} />
              <span className="min-w-0 truncate text-ink-2" title={row.message.kind === "code" ? row.message.code : undefined}>
                {row.agent ?? row.source} → <MessageText message={row.message} />
              </span>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      {items.map((item) => {
        const created = item.createdAt instanceof Date ? item.createdAt : new Date(item.createdAt);
        const row = deriveRow(item.type, item.payload);
        return (
          <div
            key={item.id}
            className="grid grid-cols-[auto_auto_1fr_auto] items-center gap-3 border-b border-line px-5 py-3 text-[13.5px] last:border-b-0 hover:bg-bg/40"
          >
            <RelativeTime
              date={created}
              className="whitespace-nowrap font-mono text-[11.5px] text-ink-2"
            />
            <VerdictPill verdict={row.verdict} />
            <span className="min-w-0 truncate text-ink-2">
              <span className="text-ink-2/80">{row.source} →</span>{" "}
              <MessageText message={row.message} />
            </span>
            {/* Capped, so a long handle cannot squeeze the message to nothing on a phone. */}
            <span className="inline-flex max-w-[110px] items-center gap-1.5 whitespace-nowrap text-[11.5px] text-ink-2 sm:max-w-[200px]" title={row.agent ?? undefined}>
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand" />
              <span className="truncate">{row.agent ?? "—"}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}
