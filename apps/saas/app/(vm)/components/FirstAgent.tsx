"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { CheckCircle2, Loader2, Lock, Plus, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CreateAgentModal, type CreateAgentApi } from "@/app/(agents)/components/CreateAgentModal";
import type { AgentQuota } from "@/app/(agents)/lib/agents.schema";
import { orpc } from "@/lib/orpc.client";
import { isPlatformRefusal } from "../lib/docker/docker-arch";
import { pagesProblemOf, type DockerHostView } from "../lib/docker/docker-hosts.types";

/**
 * The first run's welcome (`/dashboard/welcome`): This machine as setup left it (added, named,
 * checked), what nothing public means for the agents' pages, and New agent opened on This machine.
 * Creating leads to the agent's page, where its first boot shows. Also in the demo, with `demo`.
 */
export function FirstAgent({
  host: initialHost,
  quota,
  nothingPublic,
  tailnetSuffix = null,
  demo = false,
  startOpen,
  api,
}: {
  host: DockerHostView | null;
  quota: AgentQuota | null;
  /** The console has no public address: boxes call it back privately. */
  nothingPublic: boolean;
  /** Remote access with Tailscale is on: the tailnet's suffix (`tail1234.ts.net`), for the agents' other address. */
  tailnetSuffix?: string | null;
  demo?: boolean;
  /** New agent open at first (the page: when This machine is ready; the demo: when asked). */
  startOpen?: boolean;
  api?: CreateAgentApi;
}) {
  const router = useRouter();
  const [host, setHost] = useState(initialHost);
  const checking = !!host && !host.lastCheck;
  // Another program on the port the agents' pages need: no agent until it is free (the check says why).
  const pagesProblem = pagesProblemOf(host?.lastCheck);
  const [rechecking, setRechecking] = useState(false);
  const ready = !!host?.lastCheck && (host.lastCheck.ok || isPlatformRefusal(host.lastCheck)) && !pagesProblem;
  const [open, setOpen] = useState(startOpen ?? (ready && !demo));

  // The check runs after setup; it usually takes a few seconds.
  useEffect(() => {
    if (!checking || demo) return;
    const t = setInterval(() => {
      orpc.dockerHosts
        .list()
        .then((r) => {
          const now = r.hosts.find((h) => h.id === host?.id);
          if (now?.lastCheck) {
            setHost(now);
            if ((now.lastCheck.ok || isPlatformRefusal(now.lastCheck)) && !pagesProblemOf(now.lastCheck)) setOpen(true);
          }
        })
        .catch(() => {});
    }, 3000);
    return () => clearInterval(t);
  }, [checking, demo, host?.id]);

  const local = host?.publicNames?.mode === "local";
  return (
    <div className="mx-auto max-w-2xl space-y-6 py-2" data-testid="first-agent">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Your console is ready</h1>
        <p className="text-sm text-muted-foreground">Create your first agent. It runs on this machine, behind its own firewall.</p>
      </div>

      <section className="space-y-3 rounded-xl border p-4" data-testid="first-agent-machine">
        <p className="text-sm font-medium">This machine</p>
        {!host ? (
          <p className="flex items-start gap-2 text-sm">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" />
            <span className="min-w-0">
              The console could not add this machine as a Docker server. Add it on{" "}
              <Link className="underline" href="/settings/private-cloud">
                Private cloud
              </Link>
              , where its check says what is missing.
            </span>
          </p>
        ) : checking ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Checking Docker on this machine…
          </p>
        ) : pagesProblem ? (
          <div className="flex flex-wrap items-start gap-2 text-sm" role="alert" data-testid="first-agent-pages-port">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" />
            <span className="min-w-0 flex-1 basis-60 break-words">{pagesProblem}</span>
            <Button
              variant="outline"
              size="sm"
              className="ml-auto shrink-0"
              disabled={rechecking || demo}
              onClick={() => {
                if (!host) return;
                setRechecking(true);
                orpc.dockerHosts
                  .check({ id: host.id })
                  .then(setHost)
                  .catch(() => {})
                  .finally(() => setRechecking(false));
              }}
              data-testid="first-agent-recheck"
            >
              {rechecking ? <Loader2 className="size-4 animate-spin" /> : null} Check again
            </Button>
          </div>
        ) : ready ? (
          <p className="flex items-start gap-2 text-sm">
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600" />
            <span className="min-w-0 break-words">
              Docker {host.lastCheck?.serverVersion ?? ""} is ready{host.lastCheck?.arch ? ` (${host.lastCheck.arch})` : ""}.
              {host.lastCheck && !host.lastCheck.ok && host.lastCheck.problem ? ` ${host.lastCheck.problem}` : ""}
            </span>
          </p>
        ) : (
          <p className="flex items-start gap-2 text-sm">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" />
            <span className="min-w-0 break-words">
              {host.lastCheck?.problem ?? "This machine did not pass its check."} Fix it and run Check on{" "}
              <Link className="underline" href="/settings/private-cloud">
                Private cloud
              </Link>
              .
            </span>
          </p>
        )}
        {nothingPublic && (
          <p className="flex items-start gap-2 text-sm text-muted-foreground" data-testid="first-agent-private">
            <Lock className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0">
              Nothing is published. Agents call the console back on a name only they can reach, and nothing listens on your
              network or the internet.
            </span>
          </p>
        )}
        {local && (
          <div className="space-y-1 text-sm text-muted-foreground" data-testid="first-agent-pages">
            <p>
              Each agent&apos;s pages (Chat, Screen, Files) open at{" "}
              <span className="break-all font-mono text-foreground">https://&lt;agent&gt;.localhost</span>, in a browser on this
              machine. Trust the console&apos;s certificate authority once, which can sign only those names:
            </p>
            <pre className="overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs text-foreground">controlclaw console trust-ca</pre>
            <p>
              Or{" "}
              <a className="underline" href="/api/self-hosted/pages-ca">
                download it
              </a>{" "}
              and add it to this machine&apos;s trust store yourself.
            </p>
            {tailnetSuffix && (
              <p data-testid="first-agent-tailnet">
                From your other devices on your tailnet, each agent is also at{" "}
                <span className="break-all font-mono text-foreground">https://&lt;agent&gt;.{tailnetSuffix}</span>, which needs no
                certificate authority.
              </p>
            )}
          </div>
        )}
      </section>

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="brand" className="gap-2" disabled={!ready} onClick={() => setOpen(true)} data-testid="first-agent-create">
          <Plus className="size-4" /> Create your first agent
        </Button>
        <Link className="text-sm text-muted-foreground underline" href="/dashboard">
          Skip for now
        </Link>
      </div>

      {!demo || open ? (
        <CreateAgentModal
          open={open}
          onOpenChange={setOpen}
          quota={quota}
          api={api}
          onCreated={(agent) => {
            if (!demo) router.push(`/dashboard/agents/${agent.id}`);
          }}
        />
      ) : null}
    </div>
  );
}
