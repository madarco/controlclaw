"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dot } from "@/app/(dashboard)/components/console-ui";
import { orpc } from "@/lib/orpc.client";
import { DEFAULT_NODE_NAME } from "@/app/(vm)/lib/docker/console-tailnet";
import { CopyButton, PC_LIST, PcSection } from "@/app/(vm)/components/PrivateCloudParts";
import {
  TAILSCALE_DNS_URL,
  TAILSCALE_OAUTH_URL,
  TAILSCALE_POLICY_URL,
  connectRemoteAccessSchema,
  tailnetPolicy,
  type RemoteAccessView,
} from "../lib/remote-access.schema";

function message(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

/**
 * Remote access with Tailscale on a self-hosted console (docs/features/tailscale.md, "Remote access
 * to a console on one machine"): a section of Private cloud. Not connected, one line and Connect
 * Tailscale, which opens the form; connected, the console's ts.net address and the agents. With
 * `demo`, it shows that view and calls nothing (`demoOpen`: the form open).
 */
export function RemoteAccessSection({ demo, demoOpen }: { demo?: RemoteAccessView; demoOpen?: boolean }) {
  const [view, setView] = useState<RemoteAccessView | null>(demo ?? null);
  const [loadError, setLoadError] = useState("");
  const [connecting, setConnecting] = useState(!!demoOpen);

  useEffect(() => {
    if (demo) return;
    let live = true;
    orpc.remoteAccess
      .get()
      .then((v) => live && setView(v))
      .catch((e) => live && setLoadError(message(e, "Could not read Remote access.")));
    return () => {
      live = false;
    };
  }, [demo]);

  if (!loadError && (!view || view.unavailable)) return null;
  return (
    <PcSection title="Remote access" sub="Open the console and your agents from your own devices, with nothing public." data-testid="remote-access">
      {loadError ? (
        <p className="text-sm text-destructive">{loadError}</p>
      ) : view!.connected ? (
        <div className={PC_LIST}>
          <Connected view={view!} demo={!!demo} onChange={setView} />
        </div>
      ) : (
        <div className={PC_LIST}>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-[14px] py-3 sm:px-[18px] sm:py-3.5">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 text-[13.5px]">
              <b className="font-semibold text-ink">Tailscale</b>
              <span className="text-[13px] text-muted-foreground">Not connected</span>
            </div>
            {!connecting && (
              <Button variant="outline" size="sm" onClick={() => setConnecting(true)} data-testid="remote-access-open">
                Connect Tailscale
              </Button>
            )}
          </div>
          {connecting && (
            <div className="px-[14px] py-4 sm:px-[18px]">
              <ConnectForm demo={!!demo} onChange={setView} onCancel={() => setConnecting(false)} />
            </div>
          )}
        </div>
      )}
    </PcSection>
  );
}

function ConnectForm({
  demo,
  onChange,
  again,
  onCancel,
}: {
  demo: boolean;
  onChange: (v: RemoteAccessView) => void;
  again?: RemoteAccessView;
  onCancel?: () => void;
}) {
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [nodeName, setNodeName] = useState(again?.nodeName ?? DEFAULT_NODE_NAME);
  const [agentsJoin, setAgentsJoin] = useState(again?.agentsJoin ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const isKey = secret.trim().startsWith("tskey-auth-");
  const parsed = connectRemoteAccessSchema.safeParse({ clientId: isKey ? undefined : clientId, secret, nodeName, agentsJoin });
  const fieldError = secret && !parsed.success ? parsed.error.issues[0]?.message : "";
  const ready = parsed.success && (isKey || !!clientId.trim());

  async function connect() {
    if (demo || !parsed.success) return;
    setBusy(true);
    setError("");
    try {
      onChange(await orpc.remoteAccess.connect(parsed.data));
      setSecret("");
    } catch (e) {
      setError(message(e, "Could not turn on Remote access."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
        <li>
          In your tailnet&apos;s{" "}
          <a className="underline" href={TAILSCALE_POLICY_URL} target="_blank" rel="noreferrer">
            policy
          </a>
          , add the four tags and the rule below.
        </li>
        <li>
          Turn on MagicDNS and HTTPS certificates, under{" "}
          <a className="underline" href={TAILSCALE_DNS_URL} target="_blank" rel="noreferrer">
            DNS
          </a>
          .
        </li>
        <li>
          Make an{" "}
          <a className="underline" href={TAILSCALE_OAUTH_URL} target="_blank" rel="noreferrer">
            OAuth client
          </a>{" "}
          with the Auth Keys and Devices Core scopes (write), and the tag tag:controlclaw. Paste its ID and secret here.
        </li>
      </ol>
      <PolicyBlock />

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="ra-client">OAuth client ID</Label>
          <Input id="ra-client" className="font-mono" autoComplete="off" value={clientId} disabled={isKey} onChange={(e) => setClientId(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="ra-secret">Secret</Label>
          <Input id="ra-secret" type="password" className="font-mono" autoComplete="off" placeholder="tskey-client-…" value={secret} onChange={(e) => setSecret(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="ra-node">The console&apos;s name on your tailnet</Label>
          <Input id="ra-node" className="font-mono" autoComplete="off" value={nodeName} onChange={(e) => setNodeName(e.target.value)} />
        </div>
      </div>
      <p className="text-sm text-muted-foreground">
        A reusable auth key (tskey-auth-…) works for this console alone, with no client ID: it never leaves this machine, so agents
        and the firewall stay off your tailnet. With an OAuth client the console makes a key for each machine, used once, and
        removes the machines it made when they leave.
      </p>
      <Label htmlFor="ra-agents" className="flex items-start gap-2 font-normal">
        <Checkbox id="ra-agents" checked={agentsJoin} onCheckedChange={(v) => setAgentsJoin(v === true)} className="mt-0.5" />
        <span className="text-sm">New agents join the tailnet when they are created</span>
      </Label>

      {fieldError && <p className="text-sm text-destructive">{fieldError}</p>}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="brand" disabled={busy || !ready} onClick={() => void connect()} data-testid="remote-access-connect">
          {busy && <Loader2 className="size-4 animate-spin" />} {again ? "Connect again" : "Connect"}
        </Button>
        {onCancel && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}

function PolicyBlock() {
  const policy = tailnetPolicy();
  return (
    <details className="rounded-lg border p-3 text-sm">
      <summary className="cursor-pointer font-medium">The lines to add to your tailnet policy</summary>
      <p className="mt-2 text-muted-foreground">
        Members reach the console, the firewall and the agents on port 443 only. Nothing tagged reaches anything. If your policy
        still allows everything to everything, replace that rule: a tagged agent would otherwise reach your own devices.
      </p>
      <pre className="mt-2 overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs">{policy}</pre>
    </details>
  );
}

function Connected({ view, demo, onChange }: { view: RemoteAccessView; demo: boolean; onChange: (v: RemoteAccessView) => void }) {
  const [busy, setBusy] = useState<"refresh" | "disconnect" | null>(null);
  const [error, setError] = useState("");
  const [sure, setSure] = useState(false);

  async function act(what: "refresh" | "disconnect") {
    if (demo) return;
    setBusy(what);
    setError("");
    try {
      onChange(what === "refresh" ? await orpc.remoteAccess.refresh() : await orpc.remoteAccess.disconnect());
    } catch (e) {
      setError(message(e, what === "refresh" ? "Could not read Remote access." : "Could not turn off Remote access."));
    } finally {
      setBusy(null);
      setSure(false);
    }
  }

  const status =
    view.state === "on" ? (
      <Dot tone="ok">Connected</Dot>
    ) : view.state === "starting" ? (
      <span className="inline-flex items-center gap-1.5 text-[13px] text-ink-2">
        <Loader2 className="size-3.5 animate-spin" /> Joining as {view.nodeName}…
      </span>
    ) : view.state === "failed" ? (
      <Dot tone="warn">Needs attention</Dot>
    ) : (
      <Dot>Off</Dot>
    );

  return (
    <div className="space-y-3 px-[14px] py-3 sm:px-[18px] sm:py-3.5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 text-[13.5px]">
          <b className="font-semibold text-ink">Tailscale</b>
          {status}
        </div>
        {!sure && (
          <Button size="sm" variant="ghost" className="text-muted-foreground hover:text-block-fg" disabled={!!busy} onClick={() => setSure(true)} data-testid="remote-access-disconnect">
            Disconnect
          </Button>
        )}
      </div>

      {sure && (
        <div className="space-y-2 rounded-[10px] bg-muted px-3.5 py-3 text-[13px]">
          <p className="text-ink-2">
            The console, the firewall and every agent leave your tailnet. The firewall may send a code for each agent. The console is then at its
            localhost address only.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="destructive" disabled={!!busy} onClick={() => void act("disconnect")} data-testid="remote-access-disconnect-yes">
              {busy === "disconnect" && <Loader2 className="size-4 animate-spin" />} Disconnect
            </Button>
            <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setSure(false)}>
              Keep it
            </Button>
          </div>
        </div>
      )}

      <dl className="grid text-[13px]">
        {view.state === "on" && view.url && (
          <div className="grid gap-px py-2 sm:grid-cols-[130px_minmax(0,1fr)] sm:gap-3">
            <dt className="text-muted-foreground">Console</dt>
            <dd className="flex min-w-0 flex-wrap items-center gap-x-1 text-ink">
              <a className="font-mono break-all hover:text-brand hover:underline" href={view.url} target="_blank" rel="noreferrer" data-testid="remote-access-url">
                {view.url}
              </a>
              <CopyButton icon text={view.url} />
            </dd>
          </div>
        )}
        <div className="grid gap-px border-t py-2 first:border-t-0 sm:grid-cols-[130px_minmax(0,1fr)] sm:gap-3">
          <dt className="text-muted-foreground">Agents</dt>
          <dd className="min-w-0 text-ink">
            {!view.firewall.state ? (
              <>Your first agent joins when it is created{view.agentsJoin ? "" : ", if you turn it on in its Tailscale section"}.</>
            ) : !view.firewall.canServe ? (
              <span data-testid="remote-access-fw-old">
                Your firewall needs an update before agents can join: update it on the Firewall page. Until then the agents&apos; pages open on this
                machine only.
              </span>
            ) : (
              <>
                {view.agentsOn === 1 ? "1 agent is" : `${view.agentsOn} agents are`} on your tailnet, each at its own ts.net address.{" "}
                {view.agentsJoin ? "New agents join when they are created." : "New agents join when you turn it on in their Tailscale section."} Widgets
                open on this machine only.
              </>
            )}
          </dd>
        </div>
      </dl>

      {view.credential === "oauth" && view.devicesScope === false && (
        <p className="flex items-start gap-2 text-[13px] text-ink-2" data-testid="remote-access-no-devices">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-ask-fg" />
          <span className="min-w-0">
            The OAuth client has no Devices Core scope, so machines that leave stay in your tailnet&apos;s list. Add the scope to the client, then
            Connect again, or remove them in the Tailscale admin console.
          </span>
        </p>
      )}

      {view.lastError && (
        <p role="alert" className="flex items-start gap-2 text-[13px] text-ink-2">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-ask-fg" />
          <span className="min-w-0">{view.lastError}</span>
        </p>
      )}

      {view.state === "failed" ? (
        // A refused key, a stopped container: a new credential, or the same one again.
        <ConnectForm demo={demo} onChange={onChange} again={view} />
      ) : (
        <PolicyBlock />
      )}

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void act("refresh")}>
        {busy === "refresh" && <Loader2 className="size-4 animate-spin" />} Check again
      </Button>
    </div>
  );
}
