"use client";

import { useState } from "react";
import { ArrowUpRight, Loader2, ShieldAlert, ShieldCheck, Unplug } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CodeField, Sec } from "@/app/(dashboard)/components/console-ui";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import type { ConnectedAppsView, McpConnection } from "../lib/connections.schema";
import { DOCS_ENABLED } from "@/lib/docs-enabled";

export type { ConnectedAppsView };

/** The public guide to connecting an app (content/docs/mcp.mdx). */
const MCP_DOC = "/docs/mcp";

function access(scopes: string[]): string {
  return scopes.includes("cc:write") ? "Read and change" : "Read only";
}

function ConnectionItem({
  c,
  showPerson,
  showOrganization,
  busy,
  onDisconnect,
}: {
  c: McpConnection;
  showPerson: boolean;
  showOrganization: boolean;
  busy: boolean;
  onDisconnect: (c: McpConnection) => void;
}) {
  const name = c.clientName?.trim() || "An MCP client";
  return (
    <li
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-surface px-[14px] py-[10px]"
      data-testid={`connection-${c.id}`}
    >
      <div className="min-w-[12rem] flex-1">
        <div className="flex flex-wrap items-center gap-x-2 text-[13.5px] font-semibold text-ink">
          <span className="[overflow-wrap:anywhere]">{name}</span>
          {c.verifiedHost ? (
            <span className="inline-flex items-center gap-1 whitespace-nowrap text-[12px] font-normal text-ink-2">
              <ShieldCheck className="h-3.5 w-3.5 text-allow-fg" />
              {c.verifiedHost}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 whitespace-nowrap text-[12px] font-normal text-ask-fg">
              <ShieldAlert className="h-3.5 w-3.5" />
              Unverified
            </span>
          )}
        </div>
        {showPerson ? (
          <p className="text-[12.5px] text-ink-2 [overflow-wrap:anywhere]">
            {c.userName || "A member without a name"} · {c.userEmail}
          </p>
        ) : null}
        <p className="text-[12.5px] text-ink-2">
          {showOrganization ? <span className="[overflow-wrap:anywhere]">{c.organizationName} · </span> : null}
          {access(c.scopes)} · connected <RelativeTime date={c.connectedAt} /> ·{" "}
          {c.lastUsedAt ? (
            <>
              last used <RelativeTime date={c.lastUsedAt} />
            </>
          ) : (
            "never used"
          )}
        </p>
      </div>
      <Button variant="outline" size="sm" onClick={() => onDisconnect(c)} disabled={busy} data-testid={`connection-disconnect-${c.id}`}>
        <Unplug className="h-[14px] w-[14px]" />
        Disconnect
      </Button>
    </li>
  );
}

/**
 * Devices → Apps (docs/features/mcp.md). The MCP clients a person has connected, in every
 * organization, and for owners and admins every member's connections to this organization and the
 * "codes only in the console" switch. Disconnecting needs no code: it only takes access away. The
 * server checks the role on every call; this component only hides what a role cannot use.
 *
 * `live={false}` is what the demo page passes: nothing is called.
 */
export function ConnectedAppsPanel({
  initial,
  live = true,
  className,
}: {
  initial: ConnectedAppsView;
  live?: boolean;
  className?: string;
}) {
  const [view, setView] = useState(initial);
  const [target, setTarget] = useState<McpConnection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function disconnect(c: McpConnection) {
    setBusy(true);
    setError(null);
    try {
      if (live) {
        await orpc.mcpConnections.disconnect({ consentId: c.id });
        const [mine, organization] = await Promise.all([
          orpc.mcpConnections.listMine(),
          view.organization ? orpc.mcpConnections.listOrg() : Promise.resolve(null),
        ]);
        setView({ ...view, mine, organization });
      } else {
        setView({
          ...view,
          mine: view.mine.filter((x) => x.id !== c.id),
          organization: view.organization?.filter((x) => x.id !== c.id) ?? null,
        });
      }
      setTarget(null);
    } catch {
      setError("Couldn’t disconnect the app. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function setCodesInConsole(enabled: boolean) {
    setBusy(true);
    setError(null);
    try {
      if (live) await orpc.mcpConnections.setCodesInConsole({ enabled });
      setView({ ...view, codesInConsole: enabled });
    } catch {
      setError("Couldn’t change the setting. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const others = view.organization?.filter((c) => c.userId !== view.userId) ?? null;
  const nothingConnected = view.mine.length === 0 && (others?.length ?? 0) === 0;

  return (
    <Sec
      id="apps"
      title="Apps"
      sub="Apps like Claude that use ControlClaw for you over MCP. Each one works in one organization, with your role there."
      className={className}
      data-testid="connected-apps"
    >
      <div className="rounded-xl border border-line bg-surface p-4" data-testid="connected-apps-connect">
        <p className="text-[13px] text-ink-2">
          An MCP app, like Claude, can read your agents and settings, and change them if your role allows. Add this server URL to it, then sign in.
        </p>
        <CodeField text={view.serverUrl} className="mt-3" data-testid="connected-apps-server-url" />
        {DOCS_ENABLED ? (
          <a
            href={MCP_DOC}
            target="_blank"
            rel="noreferrer"
            className="mt-3 inline-flex items-center gap-1 text-[13px] font-medium text-brand hover:text-brand-ink hover:underline"
          >
            How to connect an app
            <ArrowUpRight className="h-3.5 w-3.5" />
          </a>
        ) : null}
      </div>

      {error ? (
        <div className="rounded-xl border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg">{error}</div>
      ) : null}

      {nothingConnected ? null : (
        <div className="flex flex-col gap-2">
          <h3 className="text-[14px] font-semibold text-ink">Your apps</h3>
          {view.mine.length === 0 ? (
            <p className="text-[12.5px] text-ink-2">You haven’t connected an app yet.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {view.mine.map((c) => (
                <ConnectionItem key={c.id} c={c} showPerson={false} showOrganization busy={busy} onDisconnect={setTarget} />
              ))}
            </ul>
          )}
        </div>
      )}

      {others && !nothingConnected ? (
        <div className="flex flex-col gap-2" data-testid="connected-apps-organization">
          <div>
            <h3 className="text-[14px] font-semibold text-ink [overflow-wrap:anywhere]">Everyone else in {view.organizationName}</h3>
            <p className="text-[12.5px] text-ink-2">
              Apps your members connected to this organization. Disconnect one when someone leaves or no longer needs it.
            </p>
          </div>
          {others.length === 0 ? (
            <p className="text-[12.5px] text-ink-2">Nobody else has connected an app to this organization.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {others.map((c) => (
                <ConnectionItem key={c.id} c={c} showPerson showOrganization={false} busy={busy} onDisconnect={setTarget} />
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {view.codesInConsole !== null ? (
        <div className="flex items-start gap-3 rounded-xl border border-line bg-surface p-4" data-testid="codes-in-console">
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-semibold text-ink">Confirmation codes in the console only</div>
            <p className="mt-1 text-[12.5px] text-ink-2">
              Some changes need the 6-digit code your firewall sends you. When this is on, apps can’t take that code, and you
              enter it here in the console instead. Turn it on if a connected app can also read the chat where codes arrive.
            </p>
          </div>
          <Switch
            checked={view.codesInConsole}
            disabled={busy}
            onCheckedChange={(checked) => void setCodesInConsole(checked)}
            aria-label="Confirmation codes in the console only"
            data-testid="codes-in-console-switch"
          />
        </div>
      ) : null}

      <Dialog open={target !== null} onOpenChange={(open) => (!open && !busy ? setTarget(null) : undefined)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Disconnect {target?.clientName?.trim() || "this app"}?</DialogTitle>
            <DialogDescription>
              The app loses access at its next request. To use it again, connect it and sign in again.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setTarget(null)} disabled={busy}>
              Cancel
            </Button>
            <Button onClick={() => target && void disconnect(target)} disabled={busy} data-testid="connection-disconnect-confirm">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Disconnect
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Sec>
  );
}
