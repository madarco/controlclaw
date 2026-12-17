"use client";

import { Container, Cloud } from "lucide-react";
import type { DockerHostView } from "../lib/docker/docker-hosts.types";
import { hostArchProblem, isPlatformRefusal } from "../lib/docker/docker-arch";

/** "Where it runs" in the New agent dialog, on a self-hosted console with Docker hosts (docs/plans/docker-provider.md). */
export type DockerPlacementValue = { hostId: string | null; dockerInside: boolean };

/**
 * Hosts a person may pick: those that passed their check, and those whose only problem is that the
 * box image the check read has no build for them. That read is advice (it may be older than the
 * release, or the registry answered wrong); the create's own pull decides, so the host is offered
 * with the check's sentence as a note (`platformNote`).
 */
export function readyDockerHosts(hosts: DockerHostView[]): DockerHostView[] {
  return hosts.filter((h) => (h.lastCheck?.ok && !hostArchProblem(h.lastCheck.arch, h.lastCheck.boxImage)) || isPlatformRefusal(h.lastCheck));
}

/** The note for a host offered although the box image the check read had no build for it; null otherwise. */
export function platformNote(h: DockerHostView | undefined): string | null {
  return h && isPlatformRefusal(h.lastCheck) ? `${h.lastCheck!.problem} A create pulls the image again and says so if it still has none.` : null;
}

/**
 * Hosts the box image cannot run on, with why: listed in New agent with the reason, never offered.
 * Only for the architecture (a host that failed for another reason is the Private cloud page's).
 */
export function unusableDockerHosts(hosts: DockerHostView[]): { host: DockerHostView; reason: string }[] {
  return hosts.flatMap((h) => {
    const c = h.lastCheck;
    // Only the image's platforms: offered with a note instead (`readyDockerHosts`).
    if (!c || c.ok || isPlatformRefusal(c)) return [];
    const why = hostArchProblem(c.arch, c.boxImage);
    // The same sentence as the Private cloud page: the check's own (an older check is asked to run
    // again there), else the architecture's.
    if (!why && !/^This server was checked before/.test(c.problem ?? "")) return [];
    return [{ host: h, reason: c.problem ?? why! }];
  });
}

/**
 * The choice between ControlClaw's own machines (`cloudLabel`, absent when the console creates none)
 * and each Docker host that passed its check. With a Docker host: the Docker-inside switch, off by
 * default, with what it costs.
 */
export function DockerPlacement({
  hosts,
  value,
  onChange,
  cloudLabel,
  unusable = [],
}: {
  hosts: DockerHostView[];
  /** Docker hosts that cannot take agents, with why (`unusableDockerHosts`). */
  unusable?: { host: DockerHostView; reason: string }[];
  value: DockerPlacementValue;
  onChange: (v: DockerPlacementValue) => void;
  cloudLabel: string | null;
}) {
  const ready = readyDockerHosts(hosts);
  const notUsable = unusable.length ? (
    <ul className="space-y-1 text-[12.5px] text-ink-2" data-testid="docker-placement-unusable">
      {unusable.map(({ host, reason }) => (
        <li key={host.id} className="break-words">
          <span className="font-medium text-ink">{host.name}</span>: {reason}
        </li>
      ))}
    </ul>
  ) : null;
  // No host to offer: only why the ones there are not offered, if any.
  if (!ready.length) {
    return notUsable ? (
      <fieldset className="space-y-2" data-testid="docker-placement">
        <legend className="text-[13px] font-medium text-ink">Where it runs</legend>
        {notUsable}
      </fieldset>
    ) : null;
  }
  const options: { id: string | null; label: string; sub: string }[] = [
    ...(cloudLabel ? [{ id: null, label: cloudLabel, sub: "A machine of its own" }] : []),
    ...ready.map((h) => ({
      id: h.id,
      label: h.name,
      sub: `${h.lastCheck?.desktopMemoryBytes ? "Docker Desktop" : "Docker"} on ${h.kind === "local" ? "this console's machine" : h.address}`,
    })),
  ];
  // The one note New agent adds for the host picked: its image read had no build for it. The kernel
  // and Docker Desktop's memory are on the Private cloud page, not repeated here.
  const note = value.hostId ? platformNote(ready.find((h) => h.id === value.hostId)) : null;
  return (
    <fieldset className="space-y-2" data-testid="docker-placement">
      <legend className="text-[13px] font-medium text-ink">Where it runs</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map((o) => {
          const on = value.hostId === o.id;
          return (
            <label
              key={o.id ?? "cloud"}
              className={`flex min-w-0 cursor-pointer items-start gap-2.5 rounded-[10px] border px-3 py-2.5 text-[13px] ${on ? "border-brand bg-brand/5" : "border-line"}`}
            >
              <input
                type="radio"
                name="docker-placement"
                className="mt-1"
                checked={on}
                onChange={() => onChange({ hostId: o.id, dockerInside: o.id ? value.dockerInside : false })}
                data-testid={`docker-placement-${o.id ?? "cloud"}`}
              />
              {o.id ? <Container className="mt-0.5 size-4 shrink-0 text-ink-2" /> : <Cloud className="mt-0.5 size-4 shrink-0 text-ink-2" />}
              <span className="min-w-0">
                <span className="block truncate font-medium">{o.label}</span>
                <span className="block truncate text-[12px] text-ink-2">{o.sub}</span>
              </span>
            </label>
          );
        })}
      </div>
      {notUsable}
      {value.hostId ? (
        <div className="space-y-1.5 text-[12.5px] text-ink-2">
          {note ? <p data-testid="docker-placement-note">{note}</p> : null}
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5" checked={value.dockerInside} onChange={(e) => onChange({ ...value, dockerInside: e.target.checked })} data-testid="docker-inside" />
            <span>
              <span className="font-medium text-ink">Docker inside the agent.</span> For templates that run containers. The agent runs
              privileged, which is root on the host if anything in it escapes.
            </span>
          </label>
        </div>
      ) : null}
    </fieldset>
  );
}
