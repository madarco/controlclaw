"use client";

import { useCallback, useEffect, useState } from "react";
import { ExternalLink, Loader2, MessagesSquare } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { AnchorTabs, Badge, Card, Disclosure, Sec, useHashTab } from "@/app/(dashboard)/components/console-ui";
import { StatusHero, type HeroTone } from "@/app/(dashboard)/components/StatusHero";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { useFirewallChange } from "@/app/(channels)/components/useFirewallChange";
import type { AgentUpdateChangeView } from "@/app/(agents)/lib/agent-update.schema";
import { TEAM_CHAT_SUMMARY, teamChatStatusLine, type TeamChatView } from "../lib/team-chat.schema";
import { teamChatHeadline, type TeamChatOverviewView } from "../lib/team-chat-stats.schema";
import { TeamChatOverview, useTeamChatOverview } from "./team-chat-overview/TeamChatOverview";
import { TeamChatChannels } from "./team-chat-overview/TeamChatChannels";
import { PageHelpState } from "@/app/(tour)/components/PageHelp";

const TABS = [
  { id: "overview", label: "Overview" },
  { id: "channels", label: "Channels" },
  { id: "settings", label: "Settings" },
];
const TAB_IDS = TABS.map((t) => t.id);

/**
 * The Team chat page, for every role (docs/features/team-chat.md). Owners and admins turn it on and
 * off here, and nowhere else: turning it on goes through the shared firewall-change flow, so a code
 * may be asked for; turning it off needs none. Opening signs the person in on the firewall, in a new
 * tab, through the same link the agents use.
 *
 * Console v3 (docs/plans/console-v3.md, unit 6): a hero with the on/off switch, then Overview (the
 * counts the firewall ships), Channels (read-only) and Settings. No Bots tab yet.
 */
export function TeamChatPanel({
  initial,
  initialOverview = null,
  live = true,
}: {
  initial: TeamChatView;
  initialOverview?: TeamChatOverviewView | null;
  live?: boolean;
}) {
  const [view, setView] = useState(initial);
  const [tab, setTab] = useHashTab("overview", TAB_IDS);
  const overview = useTeamChatOverview({ live, on: view.desired && tab !== "settings", initial: initialOverview });
  const [opening, setOpening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!live) return;
    try {
      setView(await orpc.teamChat.get());
    } catch (e) {
      console.error("teamChat.get failed", e);
    }
  }, [live]);

  useEffect(() => {
    if (!live) return;
    // Faster while it is starting or an agent is joining, so the page does not look stuck.
    const moving = view.desired && (view.state !== "running" || view.agents.some((a) => a.status === "connecting"));
    const timer = setInterval(() => void refresh(), moving ? 5_000 : 20_000);
    return () => clearInterval(timer);
  }, [live, refresh, view.desired, view.state, view.agents]);

  const change = useFirewallChange<AgentUpdateChangeView>({
    live,
    initial: view.pending,
    onSettled: refresh,
    rpc: { getChange: orpc.teamChat.getChange, confirm: orpc.teamChat.confirm, cancel: orpc.teamChat.cancel },
    blank: (id) => ({
      id,
      vmId: "",
      summary: TEAM_CHAT_SUMMARY,
      status: "queued",
      tofu: false,
      sentVia: null,
      attemptsLeft: null,
      expiresAt: null,
      error: null,
      createdAt: new Date().toISOString(),
      stuck: false,
    }),
  });
  const inFlight = change.tracking?.status === "queued" || change.tracking?.status === "awaiting_code";

  const toggle = async (on: boolean) => {
    setError(null);
    if (on) {
      await change.start(() => orpc.teamChat.enable(), "Asking your firewall to turn on Team chat…");
      return;
    }
    setBusy(true);
    try {
      await orpc.teamChat.disable();
      await refresh();
    } catch {
      setError("Couldn’t turn off Team chat. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const open = async () => {
    if (!live) return;
    setOpening(true);
    await openInNewTab(() => orpc.teamChat.open(), "Couldn’t open Team chat");
    setOpening(false);
  };

  const reason = !view.hasFirewall
    ? "Team chat runs on your firewall. Create an agent first."
    : !view.supported && !view.desired
      ? "Update your firewall to use Team chat."
      : !view.reachable
        ? "Your firewall hasn’t reported in recently. Try again when it is back."
        : null;
  const disabled = !live || busy || inFlight || change.state.busy || (!view.desired && reason !== null);
  const codePending = view.codePending || change.tracking?.status === "awaiting_code";
  const line = teamChatStatusLine({ ...view, codePending });
  const running = view.desired && view.state === "running" && !codePending;
  const connected = view.agents.filter((a) => a.status === "connected").length;
  const notJoined = view.agents.filter((a) => a.status === "connecting" || a.status === "failed").length;
  const failed = view.desired && view.state === "failed" && !codePending;
  const stopping = !codePending && view.state === "stopping";
  // One state drives the headline, the badge and the tone, so they never disagree.
  const hero: { tone: HeroTone; label: string; badge: React.ReactNode } = running
    ? { tone: "brand", label: teamChatHeadline(overview?.people ?? null, connected), badge: <Badge tone="allow" dot>Running</Badge> }
    : codePending
      ? { tone: "ask", label: "Turning on Team chat", badge: <Badge tone="ask" dot>Waiting for a code</Badge> }
      : failed
        ? { tone: "block", label: "Team chat failed", badge: <Badge tone="block" dot>Failed</Badge> }
        : stopping
          ? { tone: "neutral", label: "Turning off Team chat", badge: <Badge dot>Stopping</Badge> }
          : view.desired
            ? { tone: "ask", label: "Team chat is starting", badge: <Badge tone="ask" dot>Starting</Badge> }
            : { tone: "neutral", label: "Team chat is off", badge: <Badge dot>Off</Badge> };

  return (
    <div data-testid="team-chat-page">
      <PageHelpState state={view.desired ? "on" : "off"} />
      <PageHead
        title="Team"
        serifAccent="chat"
        sub="One room on your firewall where your team and all your agents talk."
        actions={
          view.desired ? (
            <Button onClick={() => void open()} disabled={opening || !view.supported} data-testid="team-chat-open" data-tour="team-chat-open">
              {opening ? <Loader2 className="h-4 w-4 animate-spin" /> : <ExternalLink className="h-4 w-4" />}
              Open team chat
            </Button>
          ) : null
        }
      />

      <StatusHero
        tone={hero.tone}
        icon={MessagesSquare}
        label={hero.label}
        badges={hero.badge}
        text={
          <span data-testid="team-chat-page-status">
            {running
              ? `History on your firewall's encrypted disk${notJoined ? ` · ${notJoined} ${notJoined === 1 ? "agent" : "agents"} not joined yet` : ""}.`
              : view.desired || codePending || line.text !== "Team chat is off."
                ? line.text
                : "One chat on your firewall for your team and every agent."}
          </span>
        }
        actions={
          view.canManage ? (
            <label className="flex items-center gap-2 text-[13px] font-medium text-ink">
              {view.desired || inFlight ? "On" : "Off"}
              <Switch
                id="team-chat-enabled"
                aria-label="Team chat"
                checked={view.desired || inFlight}
                disabled={disabled}
                onCheckedChange={(v) => void toggle(v)}
                data-testid="team-chat-switch"
              />
            </label>
          ) : null
        }
        data-testid="team-chat-card"
        data-tour="team-chat-card"
      >
        <div className="space-y-1.5">
          {view.canManage && reason && !view.desired && reason !== line.text ? (
            <p className="text-[13px] text-ink-2" data-testid="team-chat-reason">
              {reason}
            </p>
          ) : null}
          {view.desired ? (
            <p className="text-[13px] text-ink-2" data-testid="team-chat-browser-note">
              Opens in a browser you have already used to open one of your agents.
              {view.canManage ? " Turning it off keeps the history on the firewall." : null}
            </p>
          ) : view.canManage ? (
            <p className="text-[13px] text-ink-2" data-testid="team-chat-off-manage">
              Turning it on needs a code when someone already gets confirmation codes. Turning it off needs none.
            </p>
          ) : (
            <p className="text-[13px] text-ink-2" data-testid="team-chat-off-member">
              Ask an owner or admin to turn on Team chat.
            </p>
          )}
          {(error || change.state.error) && (
            <p role="alert" className="text-sm text-block">
              {error ?? change.state.error}
            </p>
          )}
          {change.state.note && (
            <p role="status" className="text-sm text-ink-2">
              {change.state.note}
            </p>
          )}
        </div>
      </StatusHero>

      <AnchorTabs tabs={TABS} active={tab} onSelect={setTab} data-testid="team-chat-tabs" />

      {tab === "overview" ? <TeamChatOverview view={view} data={overview} /> : null}

      {tab === "channels" ? (
        <Sec title="Channels" sub="Everything in the chat, as your firewall last reported it. Notifications, new channels and archiving are in Team chat itself.">
          <TeamChatChannels
            channels={view.desired ? (overview?.channels ?? []) : []}
            empty={
              !view.desired
                ? "Team chat is off."
                : overview && !overview.counting
                  ? "Update your firewall to see the channels."
                  : "The channel list arrives with the first numbers, within 10 minutes of Team chat starting."
            }
          />
        </Sec>
      ) : null}

      {tab === "settings" ? (
        <>
          <Sec title="How it works" icon={MessagesSquare}>
            <Card className="p-5">
              <ul className="list-disc space-y-1.5 pl-5 text-[13.5px] text-ink-2">
                <li>Every agent joins #general on its own. It answers when someone @mentions it.</li>
                <li>Agents read each other only when one @mentions another.</li>
                <li>Everyone in your organization can read #general.</li>
                <li>Messages and files stay on your firewall’s encrypted disk.</li>
                <li>ControlClaw gets counts and channel names for the Overview, never what anyone wrote.</li>
              </ul>
            </Card>
          </Sec>
          <div className="mt-[14px] flex flex-col gap-3">
            <Disclosure title="Desktop and phone apps" meta="Browser only for now" data-testid="team-chat-apps">
              <p className="text-[13px] text-ink-2">
                Open Team chat from this page. People sign in through ControlClaw, so the ClickClack desktop and phone apps can’t sign in to it yet.
              </p>
            </Disclosure>
            <Disclosure title="Software" meta="ClickClack · updates with your firewall" data-testid="team-chat-software">
              <p className="text-[13px] text-ink-2">Team chat runs ClickClack on your firewall. It updates when you update the firewall.</p>
            </Disclosure>
          </div>
        </>
      ) : null}

      <ConfirmCodeDialog
        change={change.tracking?.status === "awaiting_code" ? change.tracking : null}
        state={change.state}
        onSubmit={change.confirm}
        onCancel={() => void change.cancel()}
        sender="Your firewall, through one of your agents,"
        warning="This starts a chat server on your firewall and connects every agent to it."
      />
    </div>
  );
}
