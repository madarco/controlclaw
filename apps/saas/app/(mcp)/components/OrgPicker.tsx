"use client";

import { useState } from "react";
import { Building2, ChevronRight, Loader2 } from "lucide-react";
import type { MemberRole } from "@/lib/permissions";
import { OAuthShell } from "./OAuthShell";

export type OrgPickerOption = { id: string; name: string; role: MemberRole };

const ROLE_LABEL: Record<MemberRole, string> = { owner: "Owner", admin: "Admin", member: "Member" };

/** Which organization an MCP connection is for. One connection, one organization. */
export function OrgPicker(props: { organizations: OrgPickerOption[]; onPick(id: string): Promise<void> }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function pick(id: string) {
    setBusy(id);
    setError(null);
    try {
      await props.onPick(id);
    } catch {
      setError("Something went wrong. Start the connection again from your app.");
      setBusy(null);
    }
  }

  return (
    <OAuthShell testId="mcp-org-picker">
      <div className="flex flex-col gap-1.5 p-6 pb-4">
        <div className="text-lg font-medium leading-none text-ink">Choose an organization</div>
        <div className="text-[13px] leading-snug text-ink-2">
          The app will act in this organization only. To use another one, connect it again.
        </div>
      </div>
      <ul className="flex flex-col gap-2 px-6 pb-6">
        {props.organizations.map((org) => (
          <li key={org.id}>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void pick(org.id)}
              className="flex w-full items-center gap-3 rounded-xl border border-line bg-bg-2 px-4 py-3 text-left hover:border-brand-border disabled:opacity-60"
              data-testid="mcp-org-option"
            >
              <Building2 className="h-4 w-4 shrink-0 text-ink-2" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[14px] font-medium text-ink">{org.name}</span>
                <span className="block text-[12.5px] text-ink-2">{ROLE_LABEL[org.role]}</span>
              </span>
              {busy === org.id ? (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-ink-2" />
              ) : (
                <ChevronRight className="h-4 w-4 shrink-0 text-ink-2" />
              )}
            </button>
          </li>
        ))}
      </ul>
      {error ? <p className="px-6 pb-6 text-[13px] text-block-fg">{error}</p> : null}
    </OAuthShell>
  );
}
