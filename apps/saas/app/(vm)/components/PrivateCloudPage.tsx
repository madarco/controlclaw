"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, ChevronRight, Download, Laptop, Loader2, Lock, Plus, RefreshCw, Server, Shield } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { Dot } from "@/app/(dashboard)/components/console-ui";
import { cn } from "@/lib/utils";
import { orpc } from "@/lib/orpc.client";
import { RemoteAccessSection } from "@/app/(tailscale)/components/RemoteAccessSection";
import type { RemoteAccessView } from "@/app/(tailscale)/lib/remote-access.schema";
import { pagesProblemOf, type DockerHostUse, type DockerHostView } from "../lib/docker/docker-hosts.types";
import { desktopMemoryGb, platformOf } from "../lib/docker/docker-arch";
import { AddServerDialog, type ScannedKey } from "./AddServerDialog";
import { AgentAddressesDialog, addressLine } from "./AgentAddressesDialog";
import { CmdBlock, PC_LIST, PcSection, agentsLabel } from "./PrivateCloudParts";
import { probePagesTrust, type PagesTrust } from "./PagesTrustCheck";

export type PrivateCloudDemo = {
  enabled: boolean;
  hosts: DockerHostView[];
  use?: Record<string, DockerHostUse>;
  error?: string;
  /** Remote access with Tailscale; left out, the demo has no such section. */
  remoteAccess?: RemoteAccessView;
  /** The Connect Tailscale form open. */
  remoteAccessOpen?: boolean;
  /** Whether this browser trusts the console's CA; left out, the notice never shows. */
  trust?: PagesTrust;
  /** Details open on every server. */
  detailsOpen?: boolean;
  /** A dialog open: Add a server (a step, a key), Agent addresses (a server, a choice), Remove. */
  add?: { step: 1 | 2; host?: DockerHostView; scan?: ScannedKey };
  addresses?: { hostId: string; mode?: "local" | "domain" | "sslip" | "none" };
  remove?: string;
};

function message(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

const NO_USE: DockerHostUse = { agents: 0, boxes: 0, localAgentHost: null };

/**
 * `/settings/private-cloud` (docs/features/private-cloud.md): the Docker servers a self-hosted
 * console creates agents on, where their agents open, and Remote access. Owners and admins.
 * Inside the page they are "servers"; the page is Private cloud.
 */
export function PrivateCloudPage({ demo }: { demo?: PrivateCloudDemo }) {
  const [enabled, setEnabled] = useState(demo?.enabled ?? true);
  const [hosts, setHosts] = useState<DockerHostView[]>(demo?.hosts ?? []);
  const [use, setUse] = useState<Record<string, DockerHostUse>>(demo?.use ?? {});
  const [loading, setLoading] = useState(!demo);
  const [error, setError] = useState(demo?.error ?? "");
  const [adding, setAdding] = useState<{ step: 1 | 2; host: DockerHostView | null } | null>(
    demo?.add ? { step: demo.add.step, host: demo.add.host ?? null } : null,
  );
  const [addressesFor, setAddressesFor] = useState<string | null>(demo?.addresses?.hostId ?? null);
  const [removing, setRemoving] = useState<string | null>(demo?.remove ?? null);
  const [checking, setChecking] = useState<Record<string, boolean>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [proxyProblem, setProxyProblem] = useState("");
  const [moreSecurity, setMoreSecurity] = useState(false);

  const load = useCallback(async () => {
    if (demo) return;
    try {
      const r = await orpc.dockerHosts.list();
      setEnabled(r.enabled);
      setHosts(r.hosts);
      setUse(r.use);
    } catch (e) {
      setError(message(e, "Could not load the servers."));
    } finally {
      setLoading(false);
    }
  }, [demo]);

  useEffect(() => {
    void load();
  }, [load]);

  const replace = (h: DockerHostView) => setHosts((all) => (all.some((x) => x.id === h.id) ? all.map((x) => (x.id === h.id ? h : x)) : [...all, h]));
  const hasLocal = hosts.some((h) => h.kind === "local");

  async function check(h: DockerHostView) {
    if (demo) return;
    setChecking((c) => ({ ...c, [h.id]: true }));
    setRowErrors((e) => ({ ...e, [h.id]: "" }));
    try {
      replace(await orpc.dockerHosts.check({ id: h.id }));
    } catch (e) {
      setRowErrors((all) => ({ ...all, [h.id]: message(e, "Could not check this server.") }));
    } finally {
      setChecking((c) => ({ ...c, [h.id]: false }));
    }
  }

  async function addLocal() {
    if (demo) return;
    setError("");
    try {
      const h = await orpc.dockerHosts.addLocal();
      replace(h);
      void check(h);
    } catch (e) {
      setError(message(e, "Could not add this machine."));
    }
  }

  // The certificate notice: only a browser that cannot open an agent's .localhost name.
  const probeHost = hosts.find((h) => h.kind === "local" && h.publicNames?.mode === "local" && use[h.id]?.localAgentHost);
  const probeName = probeHost ? use[probeHost.id]!.localAgentHost : null;
  const [trust, setTrust] = useState<PagesTrust>(demo?.trust ?? "checking");
  useEffect(() => {
    if (demo || !probeName) return;
    let live = true;
    void probePagesTrust(probeName).then((t) => live && setTrust(t));
    return () => {
      live = false;
    };
  }, [demo, probeName]);

  const addressable = hosts.filter((h) => h.kind === "local" || !!h.hostKey);
  const editing = hosts.find((h) => h.id === addressesFor) ?? null;
  const toRemove = hosts.find((h) => h.id === removing) ?? null;

  return (
    <ConsolePage>
      <div className="mx-auto w-full max-w-[880px]">
        <PageHead
          title="Private cloud"
          sub="Run agents in Docker on your own servers: this machine, or others over SSH."
          actions={
            enabled && hosts.length > 0 ? (
              <>
                {!hasLocal && (
                  <Button variant="outline" onClick={() => void addLocal()} data-testid="docker-add-local">
                    <Laptop className="size-4" /> Add this machine
                  </Button>
                )}
                <Button variant="brand" onClick={() => setAdding({ step: 1, host: null })} data-testid="docker-add-ssh">
                  <Plus className="size-4" /> Add a server
                </Button>
              </>
            ) : null
          }
        />

        {!enabled ? (
          <p className="rounded-xl border p-5 text-sm text-muted-foreground" data-testid="docker-off">
            This console does not create agents in Docker. It is only on a self-hosted console, and{" "}
            <code className="font-mono">DOCKER_AGENTS_ENABLED=false</code> turns it off there.
          </p>
        ) : (
          <>
            <div className="mb-[26px] flex items-start gap-2 text-[13px] text-muted-foreground" data-testid="docker-warning">
              <Shield className="mt-0.5 size-3.5 shrink-0" />
              <div className="min-w-0 space-y-2">
                <p>
                  A Docker server gives this console root on that machine. Agents on one server share its kernel.{" "}
                  <button
                    type="button"
                    className="whitespace-nowrap text-brand-ink hover:underline"
                    aria-expanded={moreSecurity}
                    onClick={() => setMoreSecurity((o) => !o)}
                  >
                    {moreSecurity ? "Show less" : "Learn more"}
                  </button>
                </p>
                {moreSecurity && (
                  <>
                    <p>
                      Using Docker there, through the docker group or its socket, is the same as being root on it. Use a machine for agents only.
                    </p>
                    <p>
                      A container escape, or a flaw in ControlClaw&apos;s agent there, reaches every agent on that server and its firewall. To keep
                      agents apart from each other, use one server per agent.
                    </p>
                  </>
                )}
              </div>
            </div>

            {error && (
              <p role="alert" className="mb-4 rounded-lg border border-destructive/30 p-4 text-sm text-destructive">
                {error}
              </p>
            )}

            {loading ? (
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            ) : hosts.length === 0 ? (
              <div className="rounded-[14px] border border-dashed border-line-2 px-5 py-10 text-center" data-testid="docker-empty">
                <span className="inline-grid size-11 place-items-center rounded-xl bg-muted text-muted-foreground">
                  <Server className="size-5" />
                </span>
                <h3 className="mt-3 mb-1 text-[15px] font-semibold text-ink">No servers yet</h3>
                <p className="mx-auto max-w-[42ch] text-[13.5px] text-muted-foreground">Add the Docker on this machine, or a server the console reaches over SSH.</p>
                <div className="mt-[18px] flex flex-wrap justify-center gap-2">
                  <Button variant="brand" onClick={() => void addLocal()} data-testid="docker-add-local">
                    <Laptop className="size-4" /> Add this machine
                  </Button>
                  <Button variant="outline" onClick={() => setAdding({ step: 1, host: null })} data-testid="docker-add-ssh">
                    <Server className="size-4" /> Add a server over SSH
                  </Button>
                </div>
              </div>
            ) : (
              <div className={PC_LIST} data-testid="docker-servers">
                {hosts.map((h) => (
                  <ServerRow
                    key={h.id}
                    host={h}
                    use={use[h.id] ?? NO_USE}
                    checking={!!checking[h.id]}
                    error={rowErrors[h.id] ?? ""}
                    detailsOpen={demo?.detailsOpen}
                    onCheck={() => void check(h)}
                    onRemove={() => setRemoving(h.id)}
                    onTrustKey={() => setAdding({ step: 1, host: h })}
                    onCompareKey={() => setAdding({ step: 2, host: h })}
                  />
                ))}
              </div>
            )}

            {addressable.length > 0 && (
              <PcSection title="Agent addresses" sub="Where each agent's own pages open: its screen, files and sign-ins." data-testid="agent-addresses-section">
                {trust === "untrusted" && <CertNotice />}
                <div className={PC_LIST}>
                  {addressable.map((h) => (
                    <div key={h.id} className="flex items-start gap-4 px-[14px] py-3 sm:items-center sm:px-[18px] sm:py-[13px]" data-testid={`address-${h.kind}`}>
                      <div className="grid min-w-0 flex-1 gap-0.5 text-[13.5px] sm:grid-cols-[160px_minmax(0,1fr)] sm:items-baseline sm:gap-3">
                        <span className="font-medium break-words text-ink">{h.name}</span>
                        <span className="min-w-0 text-ink-2">{addressLine(h)}</span>
                      </div>
                      <Button variant="outline" size="sm" onClick={() => setAddressesFor(h.id)}>
                        Change
                      </Button>
                    </div>
                  ))}
                </div>
                {proxyProblem && (
                  <p role="alert" className="mt-3 flex items-start gap-2 text-[13px] text-ink-2">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0 text-ask-fg" />
                    <span className="min-w-0">Saved. {proxyProblem}</span>
                  </p>
                )}
              </PcSection>
            )}

            {/* Remote access needs the console in its container on this machine (it hides itself otherwise). */}
            {hasLocal && (!demo || demo.remoteAccess) && <RemoteAccessSection demo={demo?.remoteAccess} demoOpen={demo?.remoteAccessOpen} />}
          </>
        )}
      </div>

      {adding && (
        <AddServerDialog
          open
          onOpenChange={(o) => !o && setAdding(null)}
          host={adding.host}
          startStep={adding.step}
          onAdded={replace}
          onTrusted={(h) => {
            replace(h);
            void check(h);
          }}
          demo={demo ? { scan: demo.add?.scan } : undefined}
        />
      )}
      {editing && (
        <AgentAddressesDialog
          open
          host={editing}
          onOpenChange={(o) => !o && setAddressesFor(null)}
          onSaved={(h, problem) => {
            replace(h);
            setProxyProblem(problem ?? "");
          }}
          demo={demo ? { mode: demo.addresses?.mode } : undefined}
        />
      )}
      {toRemove && (
        <RemoveDialog
          host={toRemove}
          use={use[toRemove.id] ?? NO_USE}
          demo={!!demo}
          onClose={() => setRemoving(null)}
          onRemoved={() => {
            setHosts((all) => all.filter((x) => x.id !== toRemove.id));
            setRemoving(null);
          }}
        />
      )}
    </ConsolePage>
  );
}

/** What Details lists for a server, from its row and its last check. */
function detailsOf(host: DockerHostView): { label: string; value: React.ReactNode; mono?: boolean }[] {
  const c = host.lastCheck;
  const gb = desktopMemoryGb(c);
  const rows: { label: string; value: React.ReactNode; mono?: boolean }[] = [{ label: "Connection", value: host.where, mono: true }];
  if (c?.serverVersion) rows.push({ label: "Docker", value: `${c.serverVersion}${gb ? " (Docker Desktop)" : ""}` });
  if (c?.composeVersion) rows.push({ label: "Docker Compose", value: `${c.composeVersion}, on the console's machine` });
  if (c?.boxImage) rows.push({ label: "Box image", value: c.boxImage.image, mono: true });
  if (c?.boxImage?.platforms) rows.push({ label: "Built for", value: c.boxImage.platforms.join(", ") });
  if (c?.freeSubnetPairs != null) rows.push({ label: "Room for", value: `${c.freeSubnetPairs} more firewalls` });
  if (gb) rows.push({ label: "Memory", value: `${gb} GB, shared by every agent here. Change it in Docker Desktop's settings, under Resources.` });
  return rows;
}

function ServerRow({
  host,
  use,
  checking,
  error,
  detailsOpen,
  onCheck,
  onRemove,
  onTrustKey,
  onCompareKey,
}: {
  host: DockerHostView;
  use: DockerHostUse;
  checking: boolean;
  error: string;
  detailsOpen?: boolean;
  onCheck: () => void;
  onRemove: () => void;
  onTrustKey: () => void;
  onCompareKey: () => void;
}) {
  const [open, setOpen] = useState(!!detailsOpen);
  const ssh = host.kind === "ssh";
  const untrusted = ssh && !host.hostKey;
  const c = host.lastCheck;
  const problems = untrusted
    ? ["The console doesn't trust this server's key yet. Run the lines on the server, then compare its key."]
    : [c && !c.ok ? (c.problem ?? "This server did not pass its check.") : null, pagesProblemOf(c)].filter((p): p is string => !!p);
  const Icon = ssh ? Server : Laptop;
  const arch = platformOf(c?.arch);

  return (
    <article
      className="grid grid-cols-[34px_minmax(0,1fr)] items-start gap-x-3 p-[14px] sm:grid-cols-[34px_minmax(0,1fr)_auto] sm:px-[18px] sm:py-4"
      data-testid={`docker-host-${host.kind}`}
    >
      <span className="col-start-1 row-start-1 grid size-[34px] place-items-center rounded-[9px] bg-muted text-ink-2">
        <Icon className="size-[17px]" />
      </span>
      <div className="col-start-2 row-start-1 min-w-0">
        <h3 className="flex flex-wrap items-baseline gap-x-2 text-[14.5px] leading-[1.35] font-semibold tracking-[-0.005em] text-ink">
          <span className="break-words">{host.name}</span>
          {ssh && <span className="font-mono text-xs font-normal break-all text-muted-foreground">{host.user}@{host.address}</span>}
        </h3>
        <p className="mt-[3px] flex flex-wrap items-center gap-x-[7px] gap-y-0.5 text-[13px] text-muted-foreground" data-testid="docker-check">
          {checking ? (
            <span className="inline-flex items-center gap-1.5 font-medium text-ink-2">
              <Loader2 className="size-3 animate-spin" /> Checking…
            </span>
          ) : problems.length > 0 ? (
            <Dot tone="warn" className="font-medium">
              Needs attention
            </Dot>
          ) : !c ? (
            <Dot className="font-medium">Not checked yet</Dot>
          ) : (
            <Dot tone="ok" className="font-medium">
              Ready
            </Dot>
          )}
          <span className="text-line-2" aria-hidden="true">
            ·
          </span>
          <span>{agentsLabel(use.agents)}</span>
          {arch && (
            <>
              <span className="text-line-2" aria-hidden="true">
                ·
              </span>
              <span>{arch}</span>
            </>
          )}
        </p>
      </div>

      {problems.map((p) => (
        <p key={p} className="col-span-2 mt-2 flex max-w-[72ch] items-start gap-2 text-[13px] leading-normal text-ink-2 sm:col-span-2 sm:col-start-2" role="status" data-testid="docker-problem">
          <AlertTriangle className="mt-0.5 size-[15px] shrink-0 text-ask-fg" />
          <span className="min-w-0 break-words">{p}</span>
        </p>
      ))}
      {error && (
        <p role="alert" className="col-span-2 mt-2 text-[13px] text-destructive sm:col-span-2 sm:col-start-2">
          {error}
        </p>
      )}

      <div className="col-span-2 mt-3 flex flex-wrap items-center justify-between gap-2 sm:contents">
        <button
          type="button"
          className="-ml-1.5 inline-flex items-center gap-[5px] rounded-md px-1.5 py-1 text-[12.5px] font-medium whitespace-nowrap text-muted-foreground hover:bg-muted hover:text-ink sm:col-start-2 sm:mt-1.5 sm:justify-self-start"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          data-testid="docker-details"
        >
          <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />
          Details
        </button>
        <div className="flex gap-1.5 sm:col-start-3 sm:row-start-1">
          {untrusted ? (
            <Button variant="outline" size="sm" onClick={onTrustKey} data-testid="docker-trust-key">
              Trust its key
            </Button>
          ) : (
            <Button variant="outline" size="sm" disabled={checking} onClick={onCheck}>
              <RefreshCw className="size-3.5" /> Check
            </Button>
          )}
          <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-block-fg" onClick={onRemove} aria-label={`Remove ${host.name}`}>
            Remove
          </Button>
        </div>
      </div>

      {open && (
        <dl className="col-span-2 mt-1.5 grid rounded-[10px] bg-muted px-3.5 py-2 text-[13px] sm:col-start-2" data-testid="docker-details-list">
          {detailsOf(host).map((r) => (
            <div key={r.label} className="grid gap-px py-1 sm:grid-cols-[130px_minmax(0,1fr)] sm:gap-3">
              <dt className="text-muted-foreground">{r.label}</dt>
              <dd className={cn("min-w-0 break-words text-ink", r.mono && "font-mono text-[12px] break-all")}>{r.value}</dd>
            </div>
          ))}
          {ssh && host.hostKey && (
            <div className="grid gap-px py-1 sm:grid-cols-[130px_minmax(0,1fr)] sm:gap-3">
              <dt className="text-muted-foreground">SSH key</dt>
              <dd className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-ink">
                <span className="min-w-0 font-mono text-[12px] break-all">{host.hostKey.fingerprint}</span>
                <Button variant="ghost" size="xs" onClick={onCompareKey} data-testid="docker-compare-key">
                  Compare again
                </Button>
              </dd>
            </div>
          )}
        </dl>
      )}
    </article>
  );
}

function CertNotice() {
  return (
    <div className="mb-3 rounded-xl border border-brand-border bg-brand-soft px-4 py-3.5 dark:bg-brand-soft/40" role="status" data-testid="pages-trust">
      <div className="flex items-center gap-2 text-[13.5px] text-ink">
        <Lock className="size-4 shrink-0 text-brand" />
        <b className="font-semibold">Trust the console&apos;s certificate on this computer</b>
      </div>
      <p className="mt-1 mb-2.5 text-[13px] text-ink-2 sm:ml-6">
        This browser can&apos;t open agents&apos; pages at .localhost yet. Run this once on this computer, then reload the page:
      </p>
      <div className="flex flex-wrap items-center gap-2.5 sm:ml-6">
        <CmdBlock lines={["controlclaw console trust-ca"]} label="The command that trusts the console's certificate" className="bg-surface" />
        <span className="text-[12.5px] text-muted-foreground">or</span>
        <Button variant="outline" size="sm" asChild>
          <a href="/api/self-hosted/pages-ca" download>
            <Download className="size-3.5" /> Download certificate
          </a>
        </Button>
      </div>
    </div>
  );
}

function RemoveDialog({
  host,
  use,
  demo,
  onClose,
  onRemoved,
}: {
  host: DockerHostView;
  use: DockerHostUse;
  demo: boolean;
  onClose: () => void;
  onRemoved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [forgetBoxes, setForgetBoxes] = useState(false);
  const ssh = host.kind === "ssh";

  async function remove() {
    if (demo) return;
    setBusy(true);
    setError("");
    try {
      await orpc.dockerHosts.remove({ id: host.id, ...(forgetBoxes ? { forgetBoxes: true } : {}) });
      onRemoved();
    } catch (e) {
      setError(message(e, "Could not remove this server."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-[460px]" data-testid="remove-server">
        <DialogHeader>
          <DialogTitle>Remove {host.name}?</DialogTitle>
          <DialogDescription>
            The console forgets this server. Nothing on the server changes{forgetBoxes ? "." : " and no agent is deleted."}
            {ssh ? " To take back the console's access, remove its key from authorized_keys on the server." : ""}
          </DialogDescription>
        </DialogHeader>
        {use.boxes > 0 && !forgetBoxes && (
          <p className="text-sm text-ink-2" data-testid="remove-server-has-boxes">
            Agents or the firewall are still on this server. Delete them first, or tick the box below if the server is gone.
          </p>
        )}
        {use.boxes > 0 && (
          <label className="flex items-start gap-2 text-sm text-ink-2">
            <input type="checkbox" className="mt-1" checked={forgetBoxes} onChange={(e) => setForgetBoxes(e.target.checked)} data-testid="docker-forget-boxes" />
            <span>
              The server is gone for good: also forget the agents and the firewall that were on it. Use this only when it can&apos;t be reached any
              more. Their containers, if any are left, stay where they are.
            </span>
          </label>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
            {busy && <Loader2 className="size-4 animate-spin" />} Remove
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
