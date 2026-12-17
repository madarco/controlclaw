"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckCircle2, Clock, KeyRound, Loader2, XCircle } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { GoogleConnectFailure } from "@/app/(google)/components/GoogleConnectFailure";
import type { GoogleChangeView } from "@/app/(google)/lib/google.schema";
import {
  OAUTH_CALLBACK_CHANNEL,
  OAUTH_CALLBACK_POLL_MS,
  oauthCallbackDestination,
  oauthCallbackPhase,
  type OauthCallbackKind,
  type OauthCallbackPhase,
} from "../lib/oauth-callback";

/** The change as far as this page needs it: both change views carry these. */
export type FollowedChange = { id: string; status: string; error: string | null } & Partial<Pick<GoogleChangeView, "kind" | "createdAt" | "request">>;

/**
 * The live half of `/oauth/callback`: follows the change the server just handed to the firewall and
 * moves on when it settles.
 *
 * - Applied: tells the console tab that opened this one (if it can) and closes, or goes back to the
 *   page that started it.
 * - Waiting for a confirmation code: goes to that page, which is where the code is typed.
 * - Failed: stops and says why. For Google, with the same per-service breakdown the Google page shows.
 * - Still going after a while: says so, with a link, rather than spinning forever.
 */
export function OauthCallbackStatus({
  kind,
  changeId,
  live = true,
  fixture,
}: {
  kind: OauthCallbackKind;
  changeId: string;
  /** Demo pages pass false: no polling, no navigation, and `fixture` is what renders. */
  live?: boolean;
  fixture?: { phase: OauthCallbackPhase; change?: FollowedChange };
}) {
  const router = useRouter();
  const [phase, setPhase] = useState<OauthCallbackPhase>(fixture?.phase ?? "waiting");
  const [change, setChange] = useState<FollowedChange | null>(fixture?.change ?? null);
  const started = useRef(Date.now());
  const destination = oauthCallbackDestination(kind);

  useStripOauthParams(live);

  useEffect(() => {
    if (!live) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const loop = async () => {
      let next: OauthCallbackPhase = "waiting";
      try {
        const c: FollowedChange = kind === "google" ? await orpc.google.getChange({ changeId }) : kind === "mcp" ? await orpc.mcpServers.getChange({ changeId }) : await orpc.integrations.getChange({ changeId });
        if (stopped) return;
        setChange(c);
        next = oauthCallbackPhase(c.status, Date.now() - started.current);
      } catch (error) {
        console.error("oauth callback: getChange failed", error);
        next = oauthCallbackPhase("queued", Date.now() - started.current);
      }
      if (stopped) return;
      setPhase(next);
      if (next === "waiting") timer = setTimeout(loop, OAUTH_CALLBACK_POLL_MS);
    };
    void loop();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [live, kind, changeId]);

  // Moving on. The console tab is told either way, so it re-reads instead of waiting for its poll.
  useEffect(() => {
    if (!live || (phase !== "done" && phase !== "code")) return;
    const message = { kind, changeId, status: phase === "done" ? "applied" : "awaiting_code" };
    try {
      const channel = new BroadcastChannel(OAUTH_CALLBACK_CHANNEL);
      channel.postMessage(message);
      channel.close();
    } catch {
      // An old browser without BroadcastChannel: the console tab's own poll catches up.
    }
    if (phase === "done" && window.opener) {
      try {
        (window.opener as Window).postMessage({ type: OAUTH_CALLBACK_CHANNEL, ...message }, window.location.origin);
      } catch {
        // A cross-origin opener: nothing to tell.
      }
      window.close();
    }
    // `close` is refused for a tab the page did not open itself, so this runs in that case too.
    const t = setTimeout(() => router.replace(destination), phase === "done" ? 600 : 1_200);
    return () => clearTimeout(t);
  }, [live, phase, kind, changeId, destination, router]);

  if (phase === "failed" && change) {
    return (
      <Shell icon={<XCircle className="h-7 w-7 text-block" />} title="Couldn’t connect" testId="oauth-callback-failed">
        {/* The per-service breakdown is for a refusal. An expired or cancelled sign-in has its own line. */}
        {kind === "google" && change.status === "failed" && change.createdAt ? (
          <div className="w-full text-left">
            <GoogleConnectFailure attempt={change as GoogleChangeView} onEdit={null} />
          </div>
        ) : (
          <p className="mt-2 text-[13.5px] break-words text-ink-2" data-testid="oauth-callback-error">
            {change.error ?? (change.status === "expired" ? "The sign-in timed out. Start the connection again." : "The connection failed. Start it again.")}
          </p>
        )}
        <BackLink href={destination} label={kind === "google" ? "Back to the Google page" : "Back to Integrations"} />
      </Shell>
    );
  }
  if (phase === "done") {
    return (
      <Shell icon={<CheckCircle2 className="h-7 w-7 text-allow" />} title="Connected" testId="oauth-callback-done">
        <p className="mt-2 text-[13.5px] text-ink-2">Taking you back…</p>
        <BackLink href={destination} label="Go now" />
      </Shell>
    );
  }
  if (phase === "code") {
    return (
      <Shell icon={<KeyRound className="h-7 w-7 text-ask" />} title="One more step: the confirmation code" testId="oauth-callback-code">
        <p className="mt-2 text-[13.5px] text-ink-2">
          Your firewall sent a 6-digit code through one of your agents. Taking you to the page where you enter it…
        </p>
        <BackLink href={destination} label="Go now" />
      </Shell>
    );
  }
  if (phase === "timeout") {
    return (
      <Shell icon={<Clock className="h-7 w-7 text-ink-2" />} title="Still working" testId="oauth-callback-timeout">
        <p className="mt-2 text-[13.5px] text-ink-2">
          Your firewall is still connecting. You can leave this page, and {kind === "google" ? "the Google page" : "Integrations"} shows its progress.
        </p>
        <BackLink href={destination} label={kind === "google" ? "Open the Google page" : "Open Integrations"} />
      </Shell>
    );
  }
  return (
    <Shell icon={<Loader2 className="h-7 w-7 animate-spin text-ink-2" />} title="Finishing the connection" testId="oauth-callback-waiting">
      <p className="mt-2 text-[13.5px] text-ink-2">Your firewall is finishing the connection. This takes a few seconds.</p>
    </Shell>
  );
}

/**
 * The code and state are spent, whatever happened to them. Leaving them in the address bar leaves
 * them in the browser's history too, so they go as soon as the page is in the browser.
 */
function useStripOauthParams(enabled: boolean) {
  useEffect(() => {
    if (!enabled || !window.location.search) return;
    try {
      window.history.replaceState(window.history.state, "", window.location.pathname);
    } catch {
      // Nothing depends on it.
    }
  }, [enabled]);
}

/** For the server-rendered refusal, which has no other client code. */
export function StripOauthParams() {
  useStripOauthParams(true);
  return null;
}

function Shell({ icon, title, testId, children }: { icon: React.ReactNode; title: string; testId: string; children: React.ReactNode }) {
  return (
    <div className="mx-auto flex min-h-[60vh] max-w-[560px] flex-col items-center justify-center px-4 text-center" data-testid={testId}>
      {icon}
      <h1 className="mt-4 text-[20px] font-semibold tracking-[-0.015em] text-ink">{title}</h1>
      {children}
    </div>
  );
}

function BackLink({ href, label }: { href: string; label: string }) {
  return (
    <Link href={href} className="mt-5 inline-flex h-[34px] items-center gap-1.5 rounded-[10px] bg-ink px-3.5 text-[13px] font-semibold text-surface" data-testid="oauth-callback-back">
      {label}
    </Link>
  );
}
