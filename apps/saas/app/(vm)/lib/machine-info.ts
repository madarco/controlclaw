import type { DockerHostCheck } from "@/lib/db/schema/docker-host";
import { cpusFor } from "@/app/(vm)/lib/docker/docker-box";
import { platformOf } from "@/app/(vm)/lib/docker/docker-arch";
import { locationInfo } from "@/app/(vm)/lib/box-sizes";

/**
 * Where an agent runs and on what, from what the console already holds: the vm row and its Docker
 * host's last check. Nothing is asked of the box. A fact the console does not know is null, and the
 * page and the tools leave it out. No `server-only` import: the agent's page renders it.
 */

/**
 * The system every box image is built from. The Docker image starts `FROM ubuntu:24.04`
 * (`scripts/box-image/Dockerfile`), and the Hetzner base image is a snapshot of a server created
 * from `ubuntu-24.04` (`FALLBACK_IMAGE` in `app/(vm)/lib/base-image.ts`, docs/ops/base-image.md).
 * Change it here when those change.
 */
export const BOX_OS = "Ubuntu 24.04";

/**
 * vCPUs of the Hetzner server types the catalogue creates (`ServerTypeName` in `box-sizes.ts`), as
 * Hetzner's `server_types` lists them. A type missing here shows no CPU count.
 */
const HETZNER_VCPUS: Record<string, number> = {
  cx23: 2,
  cx33: 4,
  cx43: 8,
  cpx21: 3,
  cpx31: 4,
  cpx41: 8,
  cpx22: 2,
  cpx32: 4,
  cpx42: 8,
};

/** Hetzner's `cax` line is Arm (Ampere); every other type it sells is x86. */
export function hetznerArch(serverType: string): "arm64" | "x86_64" {
  return serverType.toLowerCase().startsWith("cax") ? "arm64" : "x86_64";
}

/** `uname -m`'s name for a Docker architecture (`x86_64`, `aarch64`, `amd64`, `arm64`), or null. */
export function archLabel(arch: string | null | undefined): string | null {
  const platform = platformOf(arch);
  if (platform === "amd64") return "x86_64";
  return platform;
}

/** What the agent's page and the tools say about the machine. Null: not known. */
export type MachineInfo = {
  /** "Ubuntu 24.04". */
  os: string | null;
  /** "x86_64" or "arm64". */
  arch: string | null;
  /** "Hetzner cx33, Helsinki", "Docker on build-1 (Ubuntu 24.04.1 LTS)", "A machine you run". */
  where: string | null;
  cpus: number | null;
  memoryGb: number | null;
  diskGb: number | null;
  /** The CPUs and memory are a container's limits, not a machine's. */
  limits: boolean;
};

/** The parts of a vm row (and its Docker host) the facts come from. */
export type MachineSource = {
  provider: string;
  serverType: string | null;
  ramGb: number | null;
  diskGb: number | null;
  internalZone: string | null;
  /** The coarse region (`vm.zone`), for a box created before its location was recorded. */
  zone: string | null;
  docker: { memoryMb: number; cpus?: number } | null;
  dockerHost: { name: string; lastCheck: DockerHostCheck | null } | null;
};

/** `vm.zone`, as the page names it (`zoneLabel`), for a box with no recorded location. */
const REGION: Record<string, string> = { eu: "EU", usa: "US", apac: "APAC" };

const NONE: MachineInfo = { os: null, arch: null, where: null, cpus: null, memoryGb: null, diskGb: null, limits: false };

export function machineInfo(src: MachineSource): MachineInfo {
  if (src.provider === "adopted") return { ...NONE, where: "A machine you run" };

  if (src.provider === "docker") {
    const check = src.dockerHost?.lastCheck ?? null;
    const memoryGb = src.docker ? Math.round(src.docker.memoryMb / 1024) : null;
    // The `--cpus` the console gave it, recorded at create and at every memory change. A row from
    // before that was recorded: the same rule (`cpusFor`) on its memory and the host's last check,
    // which is what the create used unless the host's CPUs changed since.
    const cpus = src.docker?.cpus ?? (memoryGb ? cpusFor(memoryGb, check?.cpus) : null);
    // A box takes its host's platform (docker-arch.ts): the host's architecture is the box's.
    return { os: BOX_OS, arch: archLabel(check?.arch), where: dockerWhere(src.dockerHost), cpus, memoryGb, diskGb: null, limits: true };
  }

  if (src.provider === "hetzner") {
    const type = src.serverType?.toLowerCase() ?? null;
    const city = (src.internalZone ? locationInfo(src.internalZone)?.city : null) ?? (src.zone ? REGION[src.zone] : null) ?? null;
    const where = type ? `Hetzner ${type}${city ? `, ${city}` : ""}` : city ? `Hetzner, ${city}` : "Hetzner";
    return {
      os: BOX_OS,
      arch: type ? hetznerArch(type) : null,
      where,
      cpus: type ? (HETZNER_VCPUS[type] ?? null) : null,
      memoryGb: src.ramGb,
      // The box's own disk, measured; null until somebody reads it (see `machineSizeLabel`).
      diskGb: src.diskGb && src.diskGb > 0 ? src.diskGb : null,
      limits: false,
    };
  }

  return NONE;
}

/** "Docker on build-1 (Ubuntu 24.04.1 LTS)", "Docker on This machine (Docker Desktop)". */
function dockerWhere(host: MachineSource["dockerHost"]): string {
  if (!host) return "Docker";
  // `docker info`'s OperatingSystem: the host's system, or "Docker Desktop", which does not say
  // which system it runs on.
  const os = host.lastCheck?.os?.trim();
  return os ? `Docker on ${host.name} (${os})` : `Docker on ${host.name}`;
}
