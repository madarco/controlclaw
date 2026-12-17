"use client";

import { useState } from "react";
import { Trash2 } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CodeField, Pill } from "@/app/(dashboard)/components/console-ui";
import { formatRelative } from "@/app/(dashboard)/components/RelativeTime";
import type { BrainClientView, BrainScopeId } from "../lib/brain.schema";

/**
 * Outside AI apps on the brain's MCP address (T-219), as rows of the Agents tab's list, and how to
 * add one. An app is added from the app itself (it signs in, the person approves on the Connect
 * page); here an owner or admin changes its access or removes it. Read only and an earlier end date
 * apply at once; Read and write and a later end date need the firewall's code, which the card's
 * dialog takes (`onTrack`).
 */

const SCOPE_LABEL: Record<BrainScopeId, string> = { read_write: "Read and write", read: "Read only" };

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** `YYYY-MM-DD` for a date input, in the reader's zone. */
function inputDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The end of the chosen day in the reader's zone, as an ISO time, or null for none. */
export function endOfDay(value: string): string | null {
  if (!value) return null;
  const [y, m, d] = value.split("-").map(Number);
  return new Date(y, m - 1, d, 23, 59, 59).toISOString();
}

function lastUsed(c: BrainClientView): string {
  if (!c.lastUsedAt) return "Not used in the last 30 days";
  return `Last used ${formatRelative(new Date(c.lastUsedAt), Date.now())}`;
}

export function BrainClientRows({
  clients,
  canManage,
  userId,
  busy,
  live,
  onTrack,
  onError,
  onChanged,
}: {
  clients: BrainClientView[];
  canManage: boolean;
  /** The reader: the person who connected an app may remove it too. */
  userId: string | null;
  busy: boolean;
  live: boolean;
  /** A change that waits for the firewall (and maybe a code): the card follows it. */
  onTrack: (changeId: string, client: BrainClientView, scope: BrainScopeId) => void;
  onError: (message: string) => void;
  onChanged: () => void;
}) {
  const [working, setWorking] = useState<string | null>(null);
  // Tomorrow, the earliest end date: read once, not on every render.
  const [tomorrow] = useState(() => inputDate(new Date(Date.now() + 86_400_000).toISOString()));

  const change = (c: BrainClientView, scope: BrainScopeId, expiresAt: string | null) => {
    if (!live) return;
    setWorking(c.id);
    void orpc.brain
      .clientChange({ clientId: c.id, scope, expiresAt })
      .then((r) => {
        if (r.changeId) onTrack(r.changeId, c, scope);
      })
      .catch((error: Error) => onError(error.message || "Couldn’t change the app’s access. Try again."))
      .finally(() => {
        setWorking(null);
        onChanged();
      });
  };

  const remove = (c: BrainClientView) => {
    if (!live) return;
    setWorking(c.id);
    void orpc.brain
      .clientRemove({ clientId: c.id })
      .catch((error: Error) => onError(error.message || "Couldn’t remove the app. Try again."))
      .finally(() => {
        setWorking(null);
        onChanged();
      });
  };

  return (
    <>
      {clients.map((c) => {
        const mayRemove = canManage || (!!userId && c.userId === userId);
        const disabled = busy || working === c.id;
        return (
          <li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3" data-testid={`brain-client-${c.id}`}>
            <div className="min-w-[12rem] flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-[14px] font-medium text-ink" title={c.name}>
                  {c.name}
                </span>
                <span className="shrink-0 text-[12px] text-ink-2">Outside app</span>
              </div>
              <div className="text-[12.5px] text-pretty text-ink-2" data-testid={`brain-client-state-${c.id}`}>
                {[c.site, c.person ? `connected by ${c.person}` : null, c.status === "waiting" ? "waiting for the code" : c.accessExpiresAt ? `${c.status === "expired" ? "ended" : "until"} ${day(c.accessExpiresAt)}` : null, c.status === "waiting" ? null : lastUsed(c)]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            </div>
            <div className="ml-auto flex max-w-full min-w-0 flex-wrap items-center justify-end gap-2">
              {c.status === "connected" ? (
                <Pill tone="allow" testId={`brain-client-status-${c.id}`}>
                  Connected
                </Pill>
              ) : c.status === "expired" ? (
                <Pill tone="muted" testId={`brain-client-status-${c.id}`}>
                  Expired
                </Pill>
              ) : (
                <Pill tone="ask" testId={`brain-client-status-${c.id}`}>
                  Waiting
                </Pill>
              )}
              {canManage && c.status !== "waiting" ? (
                <>
                  <Select value={c.scope} disabled={disabled} onValueChange={(v) => change(c, v as BrainScopeId, c.accessExpiresAt)}>
                    <SelectTrigger className="h-8 w-[150px] text-[13px]" aria-label={`What ${c.name} may do`} data-testid={`brain-client-scope-${c.id}`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="read_write">{SCOPE_LABEL.read_write}</SelectItem>
                      <SelectItem value="read">{SCOPE_LABEL.read}</SelectItem>
                    </SelectContent>
                  </Select>
                  <input
                    type="date"
                    className="h-8 rounded-[8px] border border-line bg-bg px-2 text-[13px] text-ink"
                    aria-label={`When ${c.name}’s access ends`}
                    title="When its access ends. Empty: no end date."
                    disabled={disabled}
                    min={tomorrow}
                    defaultValue={inputDate(c.accessExpiresAt)}
                    onBlur={(e) => {
                      const next = endOfDay(e.currentTarget.value);
                      if (inputDate(next) !== inputDate(c.accessExpiresAt)) change(c, c.scope, next);
                    }}
                    data-testid={`brain-client-end-${c.id}`}
                  />
                </>
              ) : null}
              {mayRemove ? (
                <Button size="sm" variant="ghost" disabled={disabled} onClick={() => remove(c)} aria-label={`Remove ${c.name} from the brain`} data-testid={`brain-client-remove-${c.id}`}>
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              ) : null}
            </div>
          </li>
        );
      })}
    </>
  );
}

/** Where an outside app connects, and the one line each kind needs. */
export function BrainAddApp({ mcpUrl }: { mcpUrl: string | null }) {
  if (!mcpUrl) {
    return (
      <p className="mt-4 text-[13px] text-pretty text-ink-2" data-testid="brain-add-app">
        Outside AI apps (Claude, ChatGPT, Cursor, Claude Code, Codex) can use the brain once it runs the newest software. Update it from the Settings tab.
      </p>
    );
  }
  return (
    <div className="mt-4 rounded-[12px] border border-line p-4" data-testid="brain-add-app">
      <div className="text-[14px] font-semibold text-ink">Add an outside AI app</div>
      <p className="mt-1 max-w-[70ch] text-[13px] text-pretty text-ink-2">
        Add this address to the app. It sends you here to sign in and choose what it may do, then an owner or admin types the code your firewall sends. The app sees everything in the brain.
      </p>
      <CodeField text={mcpUrl} className="mt-3" data-testid="brain-mcp-url" />
      <ul className="mt-3 space-y-1.5 text-[13px] text-ink-2">
        <li>
          <span className="font-medium text-ink">Claude, ChatGPT, Cursor:</span> add a custom connector (MCP server) with this address.
        </li>
        <li className="break-words">
          <span className="font-medium text-ink">Claude Code:</span> <code className="font-mono text-[12px]">claude mcp add --transport http brain {mcpUrl}</code>, then <code className="font-mono text-[12px]">/mcp</code> to sign in.
        </li>
        <li className="break-words">
          <span className="font-medium text-ink">Codex:</span> <code className="font-mono text-[12px]">codex mcp add brain --url {mcpUrl}</code>, then <code className="font-mono text-[12px]">codex mcp login brain</code>.
        </li>
      </ul>
    </div>
  );
}
