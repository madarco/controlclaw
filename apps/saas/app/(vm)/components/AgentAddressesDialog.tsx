"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { orpc } from "@/lib/orpc.client";
import { publicNamesSchema, type PublicNames } from "../lib/docker/docker-hosts.schema";
import { domainSuffixOf, isIPv4 } from "../lib/docker/front-proxy";
import type { DockerHostView } from "../lib/docker/docker-hosts.types";
import { CmdBlock } from "./PrivateCloudParts";

type Mode = PublicNames["mode"];

const MODES: { mode: Mode; label: string; hint: string }[] = [
  { mode: "local", label: "Only this computer", hint: "Opens in a browser on this computer only." },
  { mode: "domain", label: "Your domain", hint: "Opens anywhere, on a domain you own." },
  { mode: "sslip", label: "sslip.io, for a quick try", hint: "A free address. Not for real use." },
  { mode: "none", label: "No address", hint: "Agents have no pages." },
];

/** The line under Agent addresses: where the agents on this server open. */
export function addressLine(host: Pick<DockerHostView, "publicNames" | "domainSuffix">): React.ReactNode {
  const n = host.publicNames;
  if (n?.mode === "local") {
    return (
      <>
        Agents open at <b className="font-mono font-normal text-ink">name.localhost</b> on this computer
      </>
    );
  }
  if ((n?.mode === "domain" || n?.mode === "sslip") && host.domainSuffix) {
    return (
      <>
        Agents open at <b className="font-mono font-normal break-all text-ink">name.{host.domainSuffix}</b>
      </>
    );
  }
  return n ? "Agents have no address" : "Agents have no address yet";
}

/**
 * Where a server's agents open their pages (docs/features/private-cloud.md, Agents' pages): the
 * four choices, what the chosen one needs, and a note when agents already there keep their address or
 * lose their pages. Only this computer is for This machine only. `demo` shows a state and calls nothing.
 */
export function AgentAddressesDialog({
  host,
  open,
  onOpenChange,
  onSaved,
  demo,
}: {
  host: DockerHostView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Saved; `proxyProblem` when the server's front proxy could not be brought in step. */
  onSaved: (h: DockerHostView, proxyProblem: string | null) => void;
  demo?: { mode?: Mode };
}) {
  const saved = host.publicNames;
  const guessIp = host.address && isIPv4(host.address) ? host.address : "";
  const [mode, setMode] = useState<Mode | null>(demo?.mode ?? saved?.mode ?? null);
  const [ip, setIp] = useState(saved?.mode === "sslip" ? saved.ip : guessIp);
  const [domain, setDomain] = useState(saved?.mode === "domain" ? saved.domain : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setMode(demo?.mode ?? saved?.mode ?? null);
    setIp(saved?.mode === "sslip" ? saved.ip : guessIp);
    setDomain(saved?.mode === "domain" ? saved.domain : "");
    setError("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const value: unknown = mode === "sslip" ? { mode, ip } : mode === "domain" ? { mode, domain } : mode ? { mode } : null;
  const parsed = value ? publicNamesSchema.safeParse(value) : null;
  // Field by field: the stored value comes back from jsonb with its keys in another order.
  const unchanged = !!parsed?.success && !!saved && domainSuffixOf(parsed.data) === domainSuffixOf(saved) && parsed.data.mode === saved.mode;
  const fieldError = parsed && !parsed.success && ((mode === "sslip" && ip) || (mode === "domain" && domain)) ? parsed.error.issues[0]?.message : "";

  async function save() {
    if (demo || !parsed?.success) return;
    setBusy(true);
    setError("");
    try {
      const r = await orpc.dockerHosts.setPublicNames({ id: host.id, names: parsed.data });
      onSaved(r.host, r.proxyProblem);
      onOpenChange(false);
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "Could not save this.");
    } finally {
      setBusy(false);
    }
  }

  const d = parsed?.success && parsed.data.mode === "domain" ? parsed.data.domain : domain.trim() || "agents.example.com";
  const ipShown = ip.trim() || "203.0.113.7";
  const recordIp = host.address && isIPv4(host.address) ? host.address : "<this server's IPv4 address>";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[540px]" data-testid="agent-addresses">
        <DialogHeader>
          <DialogTitle>Agent addresses</DialogTitle>
          <DialogDescription>Server: {host.name}</DialogDescription>
        </DialogHeader>

        <div role="radiogroup" aria-label="Agent addresses" className="grid gap-1.5">
          {MODES.filter((m) => m.mode !== "local" || host.kind === "local").map((m) => {
            const on = mode === m.mode;
            return (
              <label
                key={m.mode}
                className={cn(
                  "flex cursor-pointer items-start gap-2.5 rounded-[10px] border px-3 py-2.5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50",
                  on && "border-brand shadow-[inset_0_0_0_1px_var(--brand)]",
                )}
                data-testid={`address-mode-${m.mode}`}
              >
                <input type="radio" name={`addresses-${host.id}`} checked={on} onChange={() => setMode(m.mode)} className="mt-[3px] accent-[var(--brand)]" />
                <span className="flex min-w-0 flex-wrap gap-x-2 text-[13.5px]">
                  <b className="font-medium text-ink">{m.label}</b>
                  <span className="text-[13px] text-muted-foreground">{m.hint}</span>
                </span>
              </label>
            );
          })}
        </div>

        {mode && (
          <div className="grid min-w-0 gap-2.5 text-[13.5px] text-ink-2">
            {mode === "local" && (
              <>
                <p>
                  Agents open at names like <span className="font-mono">atlas.localhost</span>. The console publishes nothing to your network or the internet.
                </p>
                <p className="text-[12.5px] text-muted-foreground">Needs: port 443 free on this computer, and this computer trusting the console&apos;s certificate once.</p>
              </>
            )}
            {mode === "domain" && (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor={`addr-domain-${host.id}`}>Domain</Label>
                  <Input id={`addr-domain-${host.id}`} className="font-mono" placeholder="agents.example.com" value={domain} onChange={(e) => setDomain(e.target.value)} />
                </div>
                <p>Add this record at your DNS provider, with this server&apos;s public address:</p>
                <CmdBlock lines={[`*.${d}  A  ${recordIp}`]} label="The DNS record" prompt={false} />
                <p className="text-[12.5px] text-muted-foreground">
                  Needs: ports 80 and 443 open on this server. For widgets, also add <span className="font-mono break-all">sandbox.atlas.{d}</span> for each agent.
                </p>
              </>
            )}
            {mode === "sslip" && (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor={`addr-ip-${host.id}`}>This server&apos;s public IPv4 address</Label>
                  <Input id={`addr-ip-${host.id}`} className="font-mono" inputMode="decimal" placeholder="203.0.113.7" value={ip} onChange={(e) => setIp(e.target.value)} />
                </div>
                <p>
                  Agents open at names like <span className="font-mono break-all">atlas.{ipShown.replaceAll(".", "-")}.sslip.io</span>.
                </p>
                <p className="text-[12.5px] text-muted-foreground">Needs: ports 80 and 443 open. sslip.io is shared with everyone, so a new agent may wait for its certificate.</p>
              </>
            )}
            {mode === "none" && <p>The console still reaches every agent. To open their pages from your own devices, connect Tailscale under Remote access.</p>}
          </div>
        )}

        {fieldError && <p className="text-sm text-destructive">{fieldError}</p>}
        {saved && mode && mode !== saved.mode && (
          <p className={cn("flex items-start gap-[7px] text-[12.5px]", mode === "none" ? "text-block-fg" : "text-muted-foreground")} data-testid="address-change-note">
            {mode === "none" ? (
              <>
                <AlertTriangle className="mt-px size-3.5 shrink-0" />
                Agents already on this server lose their pages when you save.
              </>
            ) : saved.mode === "none" ? (
              "New agents get the new address. Agents already on this server stay without pages until they are created again."
            ) : (
              "New agents get the new address. Agents already on this server keep theirs."
            )}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="brand" disabled={busy || !parsed?.success || unchanged} onClick={() => void save()} data-testid="agent-addresses-save">
            {busy && <Loader2 className="size-4 animate-spin" />} Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
