"use client";

import { useState } from "react";
import { Loader2, Lock, ShieldAlert, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { MemberRole } from "@/lib/permissions";
import { OAuthShell } from "./OAuthShell";

export type ConsentCardProps = {
  /** The name the client gave itself. Untrusted: shown as text, never as a link. */
  clientName: string | null;
  /** The host of a CIMD client id (`claude.ai`), or null for a dynamically registered client. */
  verifiedHost: string | null;
  /** Where the browser goes after this page. */
  redirectHost: string | null;
  organizationName: string;
  role: MemberRole;
  /** Whether the client asked to make changes, and whether this person may grant that. */
  write: "not_requested" | "available" | "not_allowed";
  onDecision(accept: boolean, write: boolean): Promise<void>;
};

const ROLE_LABEL: Record<MemberRole, string> = { owner: "Owner", admin: "Admin", member: "Member" };

/**
 * Lets a person connect an MCP client to one organization (`docs/plans/controlplane-mcp.md` §2.3).
 * Every name on it comes from the client, so the page says plainly which parts are verified.
 */
export function ConsentCard(props: ConsentCardProps) {
  const [write, setWrite] = useState(props.write === "available");
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const name = props.clientName?.trim() || "An MCP client";

  async function decide(accept: boolean) {
    setBusy(accept ? "allow" : "deny");
    setError(null);
    try {
      await props.onDecision(accept, accept && write);
    } catch {
      setError("Something went wrong. Start the connection again from your app.");
      setBusy(null);
    }
  }

  return (
    <OAuthShell testId="mcp-consent">
      <div className="flex flex-col gap-2 p-6 pb-4">
        <div className="text-lg font-medium leading-snug text-ink [overflow-wrap:anywhere]">
          {name} wants to use ControlClaw as you
        </div>
        {props.verifiedHost ? (
          <div className="flex items-center gap-1.5 text-[13px] text-ink-2">
            <ShieldCheck className="h-4 w-4 shrink-0 text-allow-fg" />
            <span className="[overflow-wrap:anywhere]">Published by {props.verifiedHost}</span>
          </div>
        ) : (
          <div className="flex items-center gap-1.5 text-[13px] text-ask-fg">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            <span>Unverified app. Only continue if you started this connection yourself.</span>
          </div>
        )}
      </div>

      <dl className="mx-6 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 rounded-xl border border-line bg-bg-2 p-4 text-[13px]">
        <dt className="text-ink-2">Organization</dt>
        <dd className="min-w-0 font-medium text-ink [overflow-wrap:anywhere]">{props.organizationName}</dd>
        <dt className="text-ink-2">Your role</dt>
        <dd className="text-ink">{ROLE_LABEL[props.role]}</dd>
        {props.redirectHost ? (
          <>
            <dt className="text-ink-2">Returns to</dt>
            <dd className="min-w-0 font-mono text-[12.5px] text-ink [overflow-wrap:anywhere]">{props.redirectHost}</dd>
          </>
        ) : null}
      </dl>

      <div className="flex flex-col gap-3 px-6 pt-5">
        <div className="text-[13px] font-medium text-ink">It will be able to</div>
        <label className="flex items-start gap-3 text-[13px] text-ink">
          <input type="checkbox" checked disabled className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--color-brand)]" />
          <span>
            Read your agents, firewall rules, requests and settings. Never secrets, keys or confirmation codes.
          </span>
        </label>
        {props.write !== "not_requested" ? (
          <label className="flex items-start gap-3 text-[13px] text-ink">
            <input
              type="checkbox"
              checked={write}
              disabled={props.write !== "available"}
              onChange={(e) => setWrite(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--color-brand)]"
              data-testid="mcp-consent-write"
            />
            <span className={props.write === "available" ? undefined : "text-ink-2"}>
              Change settings, and start and stop agents.
              {props.write === "not_allowed" ? " Your role can’t make changes." : null}
            </span>
          </label>
        ) : null}
        <p className="flex items-start gap-2 text-[12.5px] leading-snug text-ink-2">
          <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            It acts with your role in this organization only. Changes that weaken your firewall still need the code
            your firewall sends you. Disconnect it at any time on the Devices page, under Apps.
          </span>
        </p>
      </div>

      {error ? <p className="px-6 pt-3 text-[13px] text-block-fg">{error}</p> : null}

      <div className="flex flex-wrap justify-end gap-2 p-6">
        <Button variant="outline" onClick={() => void decide(false)} disabled={busy !== null} data-testid="mcp-consent-deny">
          {busy === "deny" ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
          Cancel
        </Button>
        <Button onClick={() => void decide(true)} disabled={busy !== null} data-testid="mcp-consent-allow">
          {busy === "allow" ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
          Allow
        </Button>
      </div>
    </OAuthShell>
  );
}
