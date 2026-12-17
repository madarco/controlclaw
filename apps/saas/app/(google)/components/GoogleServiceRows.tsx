"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { RegisterWebhookDialog } from "@/app/(webhooks)/components/RegisterWebhookDialog";
import { WebhookRevealDialog } from "@/app/(webhooks)/components/WebhookRevealDialog";
import { isGmailPush, type ListWebhooksOutput, type WebhookView } from "@/app/(webhooks)/lib/webhooks.schema";
import {
  DRIVE_SCOPE_CHOICES,
  GMAIL_SCOPE_CHOICES,
  GOOGLE_SERVICE_CATALOG,
  googleServiceRow,
  type GoogleServiceId,
  type GoogleView,
} from "../lib/google.schema";

/**
 * What the account covers, one row per service, plus the two things that are Google but are not a
 * scope: the Gmail push registration (a webhook on the firewall) and the services that do not exist
 * yet.
 *
 * Before an account is connected the services are picked in the step 1 form, so this shows one line
 * instead of repeating them as a column of switches that are all off. A line pointing to Drive
 * folders stays either way: they have their own page and work without the account.
 *
 * Narrowing happens here. Widening does not, and the row says so — Google decides the permissions at
 * consent time, so adding a service is a reconnection and `runSetGoogleServices` refuses anything
 * else.
 */

export function GoogleServiceRows({
  view,
  canAct,
  live,
  pushFixture,
  onSetServices,
}: {
  view: GoogleView;
  canAct: boolean;
  live: boolean;
  /** Demo pages pass the webhook list instead of letting the row fetch one. */
  pushFixture?: ListWebhooksOutput | null;
  onSetServices: (services: GoogleServiceId[]) => void;
}) {
  const account = view.account;
  const connected = !!account && account.state !== "removed";
  const on = account?.services ?? [];

  const scopeOf = (id: GoogleServiceId): string | null => {
    if (!account) return null;
    if (id === "gmail") return GMAIL_SCOPE_CHOICES.find((c) => c.id === account.gmailScope)?.name.toLowerCase() ?? null;
    if (id === "drive" || id === "sheets" || id === "docs") return DRIVE_SCOPE_CHOICES.find((c) => c.id === account.driveScope)?.name.toLowerCase() ?? null;
    return null;
  };

  return (
    <div className="grid gap-2" data-testid={connected ? "google-services" : "google-services-none"}>
      {connected ? (
        <>
          {GOOGLE_SERVICE_CATALOG.map((s) => {
            const row = googleServiceRow(account, s.id);
            // A connection has to cover something. Taking the last one away is a disconnection, and
            // that is a different button with a different warning.
            const last = row.on && on.length === 1;
            return (
              <ServiceRow
                key={s.id}
                testId={`google-row-${s.id}`}
                name={s.name}
                blurb={s.blurb}
                on={row.on}
                state={row.on ? scopeOf(s.id) ?? "on" : "off"}
                note={last ? "The only service left. Disconnect the account instead of turning this off." : row.needs}
                disabled={!canAct || !row.on || last}
                onToggle={() => onSetServices(on.filter((x) => x !== s.id))}
              />
            );
          })}
        </>
      ) : (
        <div className="text-[13px] text-ink-2" data-testid="google-services-waiting">
          {view.canManage ? "Connect the account above to turn services on and off here." : "Once an owner or admin connects the account, its services show here."}
        </div>
      )}

      {connected ? (
        <>
          <GmailPushRow view={view} canAct={canAct} live={live} fixture={pushFixture} />

          {/* No code behind these. One line rather than two empty rows: they say there is nothing
              to switch on, and that is all there is to say. */}
          <p className="text-[12.5px] text-ink-2" data-testid="google-services-soon">
            Coming soon: Google Meet · Voice
          </p>
        </>
      ) : null}

      {/* Drive folders have their own page. Since T-78 they can use THIS account, which is worth
          saying here: it is the only way an agent can change files in an ordinary My Drive folder,
          and Drive has to be ticked above for the option to exist. */}
      <p className="text-[12.5px] text-ink-2" data-testid="google-drive-folders-link">
        Want whole Drive folders on your agents&apos; disks?{" "}
        <Link href="/dashboard/integrations/drive-folders" className="font-medium text-ink underline">
          Set up Drive folders →
        </Link>{" "}
        They can use this account, which needs Drive above on <strong className="font-medium text-ink">Read only</strong> or{" "}
        <strong className="font-medium text-ink">Full</strong>. It is the only way an agent can change files in an ordinary My Drive folder. You
        choose there which folders each agent mounts, and mounting one gives that agent this account’s Drive access.
      </p>
    </div>
  );
}

function ServiceRow({
  testId,
  name,
  blurb,
  on,
  state,
  note,
  disabled,
  busy,
  onToggle,
  action,
}: {
  testId: string;
  name: string;
  blurb: string;
  on: boolean;
  state: string;
  note: string | null;
  disabled: boolean;
  busy?: boolean;
  onToggle?: () => void;
  action?: React.ReactNode;
}) {
  return (
    <div className="rounded-xl border border-line bg-surface" data-testid={testId}>
      <div className="flex items-start gap-3 p-3">
        <span className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", on ? "bg-allow" : "bg-line")} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-[13.5px] font-medium text-ink">{name}</span>
            <span className={cn("text-[12px]", on ? "text-allow" : "text-ink-2")} data-testid={`${testId}-state`}>
              {state}
            </span>
          </div>
          <div className="text-[12px] text-ink-2">{blurb}</div>
          {note ? (
            <div className="mt-1 text-[11.5px] text-ask" data-testid={`${testId}-note`}>
              {note}
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin text-ink-2" /> : null}
          {action}
          {onToggle ? (
            <Switch checked={on} disabled={disabled || busy} onCheckedChange={() => onToggle()} aria-label={name} data-testid={`${testId}-toggle`} />
          ) : null}
        </div>
      </div>
    </div>
  );
}


/**
 * Gmail push: the one thing on this page that is a webhook rather than a scope. Google posts to the
 * firewall, the firewall checks Google signed it, and `gog gmail watch serve` on the agent's box
 * picks it up.
 *
 * The registration is read rather than reimplemented — it is the same one the Firewall page lists,
 * found by where it delivers, and set up through the same dialog, which already has a Gmail preset.
 */
function GmailPushRow({ view, canAct, live, fixture }: { view: GoogleView; canAct: boolean; live: boolean; fixture?: ListWebhooksOutput | null }) {
  const [data, setData] = useState<ListWebhooksOutput | null>(fixture ?? null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reveal, setReveal] = useState<{ url: string; secret: string | null; changeId: string } | null>(null);

  const load = useCallback(async () => {
    if (!live) return;
    try {
      setData(await orpc.webhooks.listWebhooks());
    } catch {
      // A page that cannot list webhooks still shows every other row; this one says it does not know.
    }
  }, [live]);

  useEffect(() => {
    void load();
  }, [load]);

  const gmailOn = !!view.account && view.account.services.includes("gmail");
  const hook: WebhookView | undefined = data?.hooks.find(isGmailPush);
  const noFirewall = !!data && data.firewallHostname === null;

  const state = !data ? "unknown" : hook ? (hook.enabled ? "on" : "paused") : "not set up";
  const note = !gmailOn
    ? "Turn Gmail on first: push means Google tells your agent when a message arrives."
    : noFirewall
      ? "Google’s deliveries arrive at your firewall, and you don’t have one yet."
      : hook?.readiness === "needs_setup"
        ? "Your firewall no longer has this webhook’s secret. Register it again from the Firewall page."
        : hook
          ? null
          : "Google pushes nothing until you register this and point the Pub/Sub topic in your Cloud project at it.";

  const toggle = async (enabled: boolean) => {
    if (!hook) return;
    setBusy(true);
    try {
      await orpc.webhooks.setWebhookEnabled({ id: hook.id, enabled });
      await load();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <ServiceRow
        testId="google-row-push"
        name="Gmail push"
        blurb={
          hook
            ? `Delivers to ${hook.targetAgentName ?? "an agent"}. ${
                hook.deliveredToday === 0 && hook.refusedToday === 0 ? "Nothing in the last day." : `${hook.deliveredToday} delivered, ${hook.refusedToday} refused in the last day.`
              }`
            : "Google tells your agent when mail arrives, instead of the agent asking."
        }
        on={!!hook?.enabled}
        state={state}
        note={note}
        disabled={!canAct || !hook}
        busy={busy}
        onToggle={hook ? () => void toggle(!hook.enabled) : undefined}
        action={
          hook ? (
            <Button size="sm" variant="ghost" asChild data-testid="google-push-manage">
              <Link href="/dashboard/firewall">Manage</Link>
            </Button>
          ) : canAct && gmailOn && data && !noFirewall ? (
            <Button size="sm" variant="outline" onClick={() => setAdding(true)} data-testid="google-push-setup">
              Set up
            </Button>
          ) : null
        }
      />

      {adding && data ? (
        <RegisterWebhookDialog
          agents={data.agents}
          onClose={() => setAdding(false)}
          onRegistered={(r) => {
            setAdding(false);
            setReveal(r);
            void load();
          }}
        />
      ) : null}
      {reveal ? (
        <WebhookRevealDialog
          {...reveal}
          onClose={() => {
            setReveal(null);
            void load();
          }}
        />
      ) : null}
    </>
  );
}
