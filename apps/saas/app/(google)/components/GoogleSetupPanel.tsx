"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Check, ExternalLink, Loader2, Lock, RefreshCw, ShieldAlert, ShieldCheck, Trash2 } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { IDLE, useFirewallChange } from "@/app/(channels)/components/useFirewallChange";
import type { ListWebhooksOutput } from "@/app/(webhooks)/lib/webhooks.schema";
import {
  audienceExpires,
  googleAgentNeedsPush,
  googleServiceName,
  googleStatusLine,
  type GoogleAgentView,
  type GoogleChangeView,
  type GoogleConnectRequest,
  type GoogleServiceId,
  type GoogleView,
} from "../lib/google.schema";
import { Disclosure, StatusLine } from "@/app/(dashboard)/components/console-ui";
import { GoogleClientForm, RedirectUriLine, type ConnectFormValues } from "./GoogleClientForm";
import { GoogleServiceRows } from "./GoogleServiceRows";
import { GoogleConnectFailure } from "./GoogleConnectFailure";
import { latestFailedConnect } from "../lib/google-connect-error";
import { OAUTH_CALLBACK_CHANNEL } from "@/app/(integrations)/lib/oauth-callback";
import { StatusPill } from "@/app/(dashboard)/components/StatusPill";
import { EmailRulesLink } from "@/app/(email)/components/EmailRulesLink";

/**
 * `/dashboard/integrations/google`: everything Google, in one place
 * (docs/plans/google-setup-page.md).
 *
 * Two features meet here and neither changed underneath: the organization's own Google account and
 * its per-agent grant, and the Gmail push registration. Each keeps its own confirmation code. Drive
 * folders used to be here too; they never used this account, so they have their own page now
 * (`/dashboard/integrations/drive-folders`) and step 3 links to it.
 *
 * Every change still goes through `useFirewallChange`, one at a time for the whole organization.
 */

const POLL_ACTIVE_MS = 3_000;
const POLL_IDLE_MS = 20_000;

export interface GoogleSetupPanelProps {
  initial: GoogleView;
  /** Demo pages pass false so nothing here ever calls the RPC. */
  live?: boolean;
  /** Demo pages pass the webhook list the Gmail push row would otherwise fetch. */
  pushFixture?: ListWebhooksOutput | null;
}

export function GoogleSetupPanel({ initial, live = true, pushFixture }: GoogleSetupPanelProps) {
  const [view, setView] = useState<GoogleView>(initial);
  const [forgetting, setForgetting] = useState(false);
  const [editingClient, setEditingClient] = useState(false);
  const lastOpenId = useRef<string | null>(initial.openChange?.id ?? null);

  const refresh = useCallback(async () => {
    if (!live) return view;
    try {
      const fresh = await orpc.google.get();
      setView(fresh);
      return fresh;
    } catch (error) {
      console.error("google.get failed", error);
      return view;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live]);

  const change = useFirewallChange<GoogleChangeView>({
    live,
    initial: initial.openChange,
    onSettled: () => refresh(),
    rpc: { getChange: orpc.google.getChange, confirm: orpc.google.confirmChange, cancel: orpc.google.cancelChange },
    blank: (changeId) => ({
      id: changeId,
      kind: "connect",
      summary: "",
      status: "queued",
      authorizeUrl: null,
      tofu: false,
      sentVia: null,
      attemptsLeft: null,
      expiresAt: null,
      error: null,
      createdAt: new Date().toISOString(),
      stuck: false,
      request: null,
    }),
  });
  const { tracking, state, setState } = change;

  useEffect(() => {
    if (!live) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const loop = async () => {
      if (stopped) return;
      const fresh = await refresh();
      if (stopped) return;
      timer = setTimeout(loop, fresh.openChange ? POLL_ACTIVE_MS : POLL_IDLE_MS);
    };
    timer = setTimeout(loop, POLL_ACTIVE_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [live, refresh]);

  // The tab that came back from Google says when the firewall has finished, so this one re-reads
  // straight away (and shows the code dialog) instead of on its next poll.
  useEffect(() => {
    if (!live || typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(OAUTH_CALLBACK_CHANNEL);
    channel.onmessage = () => void refresh();
    return () => channel.close();
  }, [live, refresh]);

  // A change started elsewhere (another tab, somebody else) shows up here too.
  useEffect(() => {
    if (view.openChange && view.openChange.id !== lastOpenId.current) {
      lastOpenId.current = view.openChange.id;
      change.setTracking(view.openChange);
    }
    if (!view.openChange) lastOpenId.current = null;
  }, [view.openChange]); // eslint-disable-line react-hooks/exhaustive-deps

  // A connection attempt is under way. The firewall has the client now, so step 1 folds into its
  // summary and the sign-in button waits in step 2.
  const connectChange = tracking && (tracking.kind === "connect" || tracking.kind === "reconnect") ? tracking : null;
  useEffect(() => {
    if (connectChange) setEditingClient(false);
  }, [connectChange?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // The firewall has answered with a Google link, or with a code prompt: either way the form has
  // done its job and the step that follows takes the screen.
  useEffect(() => {
    if (tracking?.status === "awaiting_authorization" || tracking?.status === "awaiting_code") setEditingClient(false);
  }, [tracking?.status]);

  const codeChange = tracking?.status === "awaiting_code" ? tracking : null;
  const consent = tracking?.status === "awaiting_authorization" ? tracking : null;
  const account = view.account;
  const line = googleStatusLine(view);
  const failed = latestFailedConnect(view, tracking);
  const step1 = useRef<HTMLElement>(null);

  /**
   * Why nothing on this page can be changed right now, in the words the form puts under its button.
   * The notices above say the same thing at more length; this is what stops someone filling in a
   * client id, clicking Continue and getting the server's refusal back instead.
   */
  const blockedReason = !view.firewallReady
    ? "Your firewall has to be running before you can connect a Google account."
    : !view.firewallSupportsGoogle
      ? "Your firewall’s software has to be updated before it can store a Google account."
      : tracking
        ? `Your firewall is already working on another change: ${tracking.summary || "a Google account change"}. Cancel it in step 2, or wait for it to finish.`
        : null;
  const canAct = view.canManage && !blockedReason;
  /**
   * Step 1 is "saved" once the firewall holds the client: an account is connected with it, or an
   * attempt is under way. Then it folds into a summary with an Edit button. Before that, and while
   * editing, it is the form. A member sees the state and none of the controls, so they are not
   * offered a form whose submit the server would refuse — the line in its place says who can do it.
   */
  const clientSaved = !!account || !!connectChange;
  // Never while this page's own attempt is in flight. The form used to stay up after the first
  // click, and the change it had just started made it say the firewall was busy with another one.
  const showForm = view.canManage && !connectChange && (editingClient || !account);
  const summary = connectChange?.request ?? account;
  // Editing while a sign-in is waiting stops that sign-in first: the firewall takes one change at a
  // time, and the form's submit would otherwise be refused. Not while a code is being asked for —
  // that dialog is the step in front of the person.
  const canEdit =
    view.canManage && view.firewallReady && view.firewallSupportsGoogle && (connectChange ? connectChange.status !== "awaiting_code" : !tracking);
  // What a stopped sign-in had asked for, so Edit opens the form with it rather than empty.
  const [editFrom, setEditFrom] = useState<GoogleConnectRequest | null>(null);
  const editClient = async () => {
    if (connectChange) {
      setEditFrom(connectChange.request);
      await change.cancel();
    }
    setEditingClient(true);
  };
  const openStep1 = () => {
    if (clientSaved && !editingClient) void editClient();
    step1.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const toggleAgent = async (vmId: string, granted: boolean) => {
    setState({ busy: true, error: null, note: granted ? "Giving this agent the account…" : "Removing the account from this agent…" });
    let changeId: string | null;
    try {
      ({ changeId } = await orpc.google.grant({ vmId, granted }));
    } catch (error) {
      setState({ busy: false, error: (error as Error).message, note: null });
      return;
    }
    // A click that would change nothing proposes nothing, and the server says so with a null id.
    // Tracking that would leave the hook polling a change which does not exist and the page stuck
    // busy, so it is settled here: just re-read and let the checkbox snap back to the truth.
    if (!changeId) {
      setState(IDLE);
      await refresh();
      return;
    }
    change.follow(changeId, { kind: granted ? "grant" : "revoke" } as Partial<GoogleChangeView>);
  };

  /**
   * Push a granted agent's Google state again (T-64). Not a `useFirewallChange`: there is no code
   * to type and no change to follow, so it is one call and a re-read — the row's own "pushing"
   * state comes back from `google.get`, and the polling loop above is what clears it.
   */
  const repushAgent = async (vmId: string) => {
    setState({ busy: true, error: null, note: "Asking your firewall to send it again…" });
    try {
      await orpc.google.repushAgent({ vmId });
    } catch (error) {
      setState({ busy: false, error: (error as Error).message, note: null });
      return;
    }
    setState(IDLE);
    await refresh();
  };

  const setServices = (services: GoogleServiceId[]) => {
    setState(IDLE);
    void change.start(() => orpc.google.setServices({ services }), "Changing what the account covers…", { kind: "set_services" } as Partial<GoogleChangeView>);
  };

  // Google signs a testing-mode app's account out every seven days, so a connected account whose
  // consent screen is still in Testing is the one thing on this page asking for attention.
  const expiring = !!account && audienceExpires(account.audience);
  const grantedAgents = view.agents.filter((a) => a.granted).length;
  const liveServices = account?.services.length ?? 0;

  return (
    <div data-testid="google-setup">
      {/* Everything that has to be read before the steps: where this organization stands, and
          anything stopping a change from going through. The steps below carry their own rhythm
          on the numbered rail, so the spacing lives here rather than on the wrapper. */}
      <div className="mb-7 flex flex-col gap-4 empty:mb-0">
        {account ? (
          <StatusLine tone={expiring ? "warn" : account.state === "active" ? "ok" : "neutral"} data-testid="google-summary">
            <b>{line.text}</b> as {account.accountLabel ?? "your Google account"} · {grantedAgents} of{" "}
            {view.agents.length} {view.agents.length === 1 ? "agent" : "agents"} · {liveServices}{" "}
            {liveServices === 1 ? "service" : "services"}
            {expiring ? <span className="text-ask-fg"> · Google signs it out every 7 days.</span> : null}
          </StatusLine>
        ) : null}

        {!view.firewallReady ? (
          <Notice testId="google-no-firewall">
            Your Google account is held by your firewall, so it can only be set up once the firewall is running.{" "}
            <Link href="/dashboard/firewall" className="font-medium underline">
              Firewall
            </Link>
          </Notice>
        ) : !view.firewallSupportsGoogle ? (
          <Notice testId="google-firewall-old">
            Your firewall’s software does not know about Google accounts yet. Update it from the{" "}
            <Link href="/dashboard/firewall" className="font-medium underline">
              Firewall
            </Link>{" "}
            page.
          </Notice>
        ) : null}

        {/* Someone coming back from Google lands at the top, and the details are in step 2. */}
        {failed ? (
          <StatusLine tone="err" data-testid="google-failure-summary">
            <b>The last attempt to connect didn’t work.</b> Step 2 says why and how to fix it.
          </StatusLine>
        ) : null}
      </div>

      <Step
        n={1}
        sectionRef={step1}
        title="Your Google sign-in app"
        state={clientSaved && !showForm ? "done" : "todo"}
        sub="Create an OAuth app in your organization’s Google Cloud, or in your personal account. Then connect the Google account you want to use. Your username and password never pass through ControlClaw."
      >
        {showForm ? (
          <GoogleClientForm
            // The fields are read once, at mount. A failure that arrives after the form is up (the
            // re-read lands a moment after the change settles) remounts it with what was picked.
            key={failed?.id ?? "client-form"}
            view={view}
            busy={state.busy}
            error={state.error}
            reconnect={!!account}
            blockedReason={blockedReason}
            prefill={failed?.request ?? editFrom}
            onCancel={
              account
                ? () => {
                    setEditFrom(null);
                    setEditingClient(false);
                  }
                : null
            }
            onSubmit={(values: ConnectFormValues) => {
              setEditFrom(null);
              // Re-read afterwards: if the server refused because another change really is open,
              // the page adopts it and step 2 shows what it is, with a Cancel.
              void change.start(() => orpc.google.connect(values), "Sending the app to your firewall…", {
                kind: account ? "reconnect" : "connect",
                // What the summary shows until the first poll brings the server's copy. No secret.
                request: {
                  clientId: values.clientId,
                  projectId: values.projectId || null,
                  services: values.services,
                  gmailScope: values.gmailScope,
                  driveScope: values.driveScope,
                  audience: values.audience,
                },
              } as Partial<GoogleChangeView>).then(() => void refresh());
            }}
          />
        ) : clientSaved ? (
          <div className="grid grid-cols-[minmax(0,1fr)] gap-3 rounded-xl border border-line bg-surface p-4" data-testid="google-client-summary">
            <dl className="grid gap-1 text-[13px]">
              <Field label="Client ID" value={summary?.clientId ?? "—"} mono />
              <Field label="Client secret" value="held by your firewall" />
              <Field label="Cloud project" value={summary?.projectId || "none"} mono={!!summary?.projectId} />
              <Field label="Services" value={summary?.services.length ? summary.services.map((s) => googleServiceName(s)).join(", ") : "—"} />
            </dl>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <Button
                size="sm"
                variant="outline"
                disabled={!canEdit}
                onClick={() => void editClient()}
                data-testid="google-reconnect"
              >
                Edit
              </Button>
              <span className="text-[12px] text-ink-2">
                {connectChange ? "Editing stops the sign-in that is waiting." : "Replace the app, or ask Google for more access."}
              </span>
            </div>
            <Disclosure title="Redirect address" meta="What your OAuth client has to list">
              <RedirectUriLine uri={view.redirectUri} />
            </Disclosure>
          </div>
        ) : (
          <div className="grid gap-3" data-testid="google-connect-forbidden">
            <RedirectUriLine uri={view.redirectUri} />
            <div className="text-[13px] text-ink-2">Only owners and admins can connect a Google account.</div>
          </div>
        )}
      </Step>

      <Step
        n={2}
        title="The account"
        state={failed || (account && expiring) ? "warn" : account ? "done" : clientSaved ? "todo" : "locked"}
        sub="One Google account for the whole organization, stored on your firewall. The agents never get the credential itself."
      >
        {failed ? <GoogleConnectFailure attempt={failed} onEdit={view.canManage ? openStep1 : null} /> : null}

        {/* The person is at Google. The link is the only thing that finishes this, so it is the step. */}
        {consent?.authorizeUrl ? (
          <div className="flex flex-col gap-2 rounded-xl border border-brand-border bg-brand-soft px-3 py-2.5 text-[13px]" data-testid="google-consent-step">
            <div className="text-brand-ink">Sign in at Google and allow the access you picked. Your firewall is waiting.</div>
            <div className="flex flex-wrap items-center gap-2">
              <Button asChild size="sm">
                <a href={consent.authorizeUrl} target="_blank" rel="noreferrer" data-testid="google-consent-link">
                  Sign in with Google <ExternalLink className="ml-1 h-3.5 w-3.5" />
                </a>
              </Button>
              <Button size="sm" variant="ghost" onClick={() => change.cancel()} data-testid="google-consent-cancel">
                Cancel
              </Button>
            </div>
          </div>
        ) : null}

        <div className="grid grid-cols-[minmax(0,1fr)] gap-3 rounded-xl border border-line bg-surface p-4" data-testid="google-account-card">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <StatusPill tone={line.tone} data-testid="google-account-status">
              {line.text}
            </StatusPill>
            {account?.accountLabel ? (
              <span className="truncate text-[13px] font-medium text-ink" data-testid="google-account-label">
                {account.accountLabel}
              </span>
            ) : null}
            {account ? (
              <span className="inline-flex items-center gap-1 text-ink-2" title="Your firewall keeps the credential. Agents have only a stand-in.">
                <ShieldCheck className="h-3 w-3" /> proxy-held
              </span>
            ) : null}
          </div>

          {/* Same test as emailMailboxes(), so the link never lands on the no-mailbox placeholder. */}
          {account?.accountLabel && account.services.includes("gmail") ? <EmailRulesLink /> : null}

          {!account && !clientSaved ? (
            <div className="flex gap-2 text-[13px] text-ink-2" data-testid="google-account-locked">
              <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div>
                {view.canManage
                  ? "Step 1 comes first. Once your sign-in app is saved, the button to sign in with Google appears here."
                  : "Nothing is connected yet. An owner or admin sets up the sign-in app in step 1, then signs in here."}
              </div>
            </div>
          ) : !account && connectChange && !consent && !codeChange ? (
            <div className="text-[13px] text-ink-2">Your firewall is preparing the Google sign-in link…</div>
          ) : null}

          {account && audienceExpires(account.audience) ? (
            <div className="flex gap-2 rounded-xl border border-ask-border bg-ask-soft px-3 py-2 text-[13px] text-ask-fg" data-testid="google-account-expiry-warning">
              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div>
                Your OAuth app is still in Testing, so Google ends this connection after seven days and you have to reconnect. To stop that, publish the app in
                the Google Cloud console: pick <strong>In production</strong> on the OAuth consent screen.
              </div>
            </div>
          ) : null}

          {/* The callout above already says it, with the fix; the same text twice is noise. */}
          {state.error && state.error !== failed?.error ? (
            <div className="rounded-xl border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg" data-testid="google-error">
              {state.error}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            {account ? (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!view.canManage}
                  onClick={() => void orpc.google.refreshAgents().then(() => refresh())}
                  title="Check which agents have the account"
                  data-testid="google-refresh"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </Button>
                <Button size="sm" variant="outline" disabled={!canAct} onClick={() => setForgetting(true)} title="Disconnect" data-testid="google-forget">
                  <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                  Disconnect
                </Button>
              </>
            ) : null}
            {tracking && !consent && !codeChange ? (
              <span className="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-2" data-testid="google-change-in-progress">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin" /> {tracking.summary || "Working…"}
                </span>
                {view.canManage ? (
                  <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => void change.cancel()} data-testid="google-change-cancel">
                    Cancel
                  </Button>
                ) : null}
              </span>
            ) : null}
          </div>
        </div>
      </Step>

      <Step
        n={3}
        title="Services"
        state={account ? "done" : "todo"}
        sub="What agents can reach with this account. Turning one off works right away. Turning one on means reconnecting, because Google only grants new access at sign-in."
      >
        <GoogleServiceRows
          view={view}
          canAct={canAct}
          live={live}
          pushFixture={pushFixture}
          onSetServices={setServices}
        />
      </Step>

      <Step
        n={4}
        last
        title="Which agents can use it"
        state={account ? "done" : "todo"}
        sub="Your firewall enforces this, so removing access works even if an agent is offline or compromised."
      >
        {!account ? (
          <div className="text-[13px] text-ink-2">Connect the account first.</div>
        ) : view.agents.length === 0 ? (
          <div className="text-[13px] text-ink-2">You have no agents yet.</div>
        ) : (
          <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5" data-testid="google-agents">
            {view.agents.map((a) => (
              <div key={a.vmId} className="flex items-center gap-2 text-[13px] text-ink" data-testid={`google-agent-${a.name}`}>
                <label className="flex min-w-0 flex-1 items-center gap-2">
                  <Checkbox
                    checked={a.granted}
                    disabled={!canAct || account.state !== "active"}
                    onCheckedChange={(checked) => void toggleAgent(a.vmId, checked === true)}
                    data-testid={`google-agent-toggle-${a.name}`}
                  />
                  <span className="truncate">{a.displayName || a.name}</span>
                  {a.granted && a.gogVersion ? <span className="font-mono text-[11px] text-ink-2">gog {a.gogVersion}</span> : null}
                  {a.granted && a.reportedAt && !a.hasPlaceholder ? (
                    <span className="text-[11px] text-ask" title={a.lastError ?? "The agent hasn’t picked it up yet"}>
                      not on the box yet
                    </span>
                  ) : null}
                  {a.lastError ? <span className="truncate text-[11px] text-block">{a.lastError}</span> : null}
                </label>
                <RetryPush agent={a} canAct={canAct} accountActive={account.state === "active"} busy={state.busy} onRetry={() => void repushAgent(a.vmId)} />
              </div>
            ))}
          </div>
        )}
      </Step>

      {view.recent.length > 0 ? (
        <Disclosure title="Recent changes" meta={String(view.recent.length)} data-testid="google-recent">
          <ul className="grid gap-1">
            {view.recent.map((r) => (
              <li key={r.id} className="flex flex-wrap items-baseline gap-2 text-[12.5px] text-ink-2">
                <span className="text-ink">{r.summary || r.kind}</span>
                <span className={cn(r.status === "applied" ? "text-allow" : r.status === "failed" ? "text-block" : "text-ink-2")}>{r.status}</span>
                <span>{new Date(r.createdAt).toLocaleString()}</span>
                {r.error ? <span className="text-block">{r.error}</span> : null}
              </li>
            ))}
          </ul>
        </Disclosure>
      ) : null}

      <ConfirmCodeDialog
        change={codeChange}
        state={state}
        sender="Your agent"
        warning={<>Confirming lets the agents you picked read and act on this Google account through your firewall. The credential never reaches them.</>}
        onSubmit={change.confirm}
        onCancel={() => change.cancel()}
      />

      <AlertDialog open={forgetting} onOpenChange={(open) => !open && setForgetting(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect this Google account?</AlertDialogTitle>
            <AlertDialogDescription>
              Your firewall deletes the account, and every agent loses it on its next command. Nothing changes at Google: to remove ControlClaw’s access there
              too, go to myaccount.google.com.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              data-testid="google-forget-confirm"
              onClick={() => {
                setForgetting(false);
                void change.start(() => orpc.google.forget(), "Disconnecting…", { kind: "forget" } as Partial<GoogleChangeView>);
              }}
            >
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * "Retry" on one agent's row (T-64): push the account to this box again, no confirmation code.
 *
 * Only shown when the row says the box was granted the account and has not got it — see
 * `googleAgentNeedsPush`. A button offered on every row would read as "something here needs
 * clicking", and the state it fixes is the uncommon one: a box rebuilt or rebooted after the
 * grant, or a push that failed once. Both used to cost two confirmation codes to clear, because
 * revoking the grant and granting it again was the only thing that queued another push.
 */
function RetryPush({
  agent,
  canAct,
  accountActive,
  busy,
  onRetry,
}: {
  agent: GoogleAgentView;
  canAct: boolean;
  accountActive: boolean;
  busy: boolean;
  onRetry: () => void;
}) {
  if (agent.pushing) {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-ink-2" data-testid={`google-agent-pushing-${agent.name}`}>
        <Loader2 className="h-3 w-3 animate-spin" /> sending
      </span>
    );
  }
  if (!googleAgentNeedsPush(agent)) return null;
  return (
    <Button
      size="sm"
      variant="outline"
      className="h-6 shrink-0 px-2 text-[11px]"
      disabled={!canAct || !accountActive || busy}
      onClick={onRetry}
      title="Send the Google account to this agent again. No confirmation code needed: you already gave it access."
      data-testid={`google-agent-retry-${agent.name}`}
    >
      <RefreshCw className="mr-1 h-3 w-3" />
      Send again
    </Button>
  );
}

/**
 * One step of the setup, on a numbered rail. `state` is what the step is: `done` when there is
 * nothing left to do in it, `warn` when it is the one asking for attention, `locked` when an
 * earlier step has to be finished first, `todo` otherwise.
 */
function Step({
  n,
  title,
  sub,
  state = "todo",
  last,
  sectionRef,
  children,
}: {
  n: number;
  title: string;
  sub: string;
  state?: "done" | "warn" | "todo" | "locked";
  last?: boolean;
  sectionRef?: React.Ref<HTMLElement>;
  children: React.ReactNode;
}) {
  return (
    <section ref={sectionRef} className="relative grid scroll-mt-[70px] grid-cols-[32px_minmax(0,1fr)] gap-x-[14px] pb-7" data-testid={`google-step-${n}`}>
      {!last ? <span className="absolute top-[34px] bottom-1 left-[15px] w-0.5 bg-line" aria-hidden="true" /> : null}
      <span
        className={cn(
          "grid h-8 w-8 place-items-center rounded-full border text-[13px] font-semibold",
          state === "done"
            ? "border-allow-border bg-allow-soft text-allow-fg"
            : state === "warn"
              ? "border-ask-border bg-ask-soft text-ask-fg"
              : state === "locked"
                ? "border-line bg-bg-2 text-ink-2"
                : "border-brand-border bg-brand-soft text-brand-soft-fg",
        )}
        data-state={state}
      >
        {state === "done" ? <Check className="h-[15px] w-[15px]" /> : n}
      </span>
      <div className="min-w-0">
        <h2 className="mt-[5px] mb-0.5 text-[15.5px] font-semibold text-ink">{title}</h2>
        <p className="mb-3 max-w-[68ch] text-[13px] text-ink-2">{sub}</p>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-3">{children}</div>
      </div>
    </section>
  );
}

function Notice({ testId, children }: { testId: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-2 rounded-xl border border-ask-border bg-ask-soft px-3 py-2 text-[13px] text-ask-fg" data-testid={testId}>
      <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <div>{children}</div>
    </div>
  );
}

function Field({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex flex-wrap gap-2">
      <dt className="w-36 shrink-0 text-ink-2">{label}</dt>
      <dd className={cn("min-w-0 break-all text-ink", mono && "font-mono text-[12px]")}>{value}</dd>
    </div>
  );
}
