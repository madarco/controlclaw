/**
 * Unit tests for the machine facts on an agent's page and in the tools (no DB calls).
 * Run: npx tsx "app/(vm)/lib/machine-info.test.ts"
 */
import assert from "node:assert/strict";
import type { DockerHostCheck } from "@/lib/db/schema/docker-host";
import { BOX_OS, archLabel, hetznerArch, machineInfo, type MachineSource } from "./machine-info";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
};

const base: MachineSource = { provider: "hetzner", serverType: "cx33", ramGb: 8, diskGb: 80, internalZone: "hel1", zone: "eu", docker: null, dockerHost: null };
const check = (over: Partial<DockerHostCheck>): DockerHostCheck => ({
  ok: true, problem: null, serverVersion: "28.1.1", composeVersion: "2.29.0", arch: "x86_64", os: "Ubuntu 24.04.1 LTS", rootless: false, freeSubnetPairs: 10, cpus: 8, ms: 10, ...over,
});

t("a Hetzner box: its type, its city, its CPUs, memory and measured disk", () => {
  assert.deepEqual(machineInfo(base), { os: BOX_OS, arch: "x86_64", where: "Hetzner cx33, Helsinki", cpus: 4, memoryGb: 8, diskGb: 80, limits: false });
});

t("a Hetzner box created before its location was recorded names the region", () => {
  assert.equal(machineInfo({ ...base, internalZone: null, zone: "usa" }).where, "Hetzner cx33, US");
});

t("a disk nobody measured and a type the table lacks are unknown, not guessed", () => {
  const info = machineInfo({ ...base, serverType: "cpx11", diskGb: null });
  assert.equal(info.cpus, null);
  assert.equal(info.diskGb, null);
  assert.equal(info.arch, "x86_64");
});

t("cax types are arm64, the rest x86_64", () => {
  assert.equal(hetznerArch("cax21"), "arm64");
  assert.equal(hetznerArch("CX33"), "x86_64");
  assert.equal(hetznerArch("cpx42"), "x86_64");
});

t("Docker's architecture names read as uname -m says them", () => {
  assert.equal(archLabel("x86_64"), "x86_64");
  assert.equal(archLabel("amd64"), "x86_64");
  assert.equal(archLabel("aarch64"), "arm64");
  assert.equal(archLabel(null), null);
});

t("a box in Docker: its host's name and system, the host's architecture, its container limits", () => {
  const info = machineInfo({ ...base, provider: "docker", serverType: null, diskGb: null, internalZone: null, docker: { memoryMb: 4096 }, dockerHost: { name: "build-1", lastCheck: check({}) } });
  assert.deepEqual(info, { os: BOX_OS, arch: "x86_64", where: "Docker on build-1 (Ubuntu 24.04.1 LTS)", cpus: 2, memoryGb: 4, diskGb: null, limits: true });
});

t("Docker Desktop on an Apple silicon Mac: arm64, and only what docker info says of the system", () => {
  const info = machineInfo({ ...base, provider: "docker", docker: { memoryMb: 8192 }, dockerHost: { name: "This machine", lastCheck: check({ arch: "aarch64", os: "Docker Desktop", cpus: 2 }) } });
  assert.equal(info.where, "Docker on This machine (Docker Desktop)");
  assert.equal(info.arch, "arm64");
  // The CPU limit is capped at the host's CPUs, as the create capped it.
  assert.equal(info.cpus, 2);
});

t("a box in Docker: the CPU limit recorded at create wins over the rule", () => {
  const info = machineInfo({ ...base, provider: "docker", docker: { memoryMb: 8192, cpus: 4 }, dockerHost: { name: "build-1", lastCheck: check({ cpus: 2 }) } });
  assert.equal(info.cpus, 4);
});

t("a Docker host never checked: its name, and nothing guessed", () => {
  const info = machineInfo({ ...base, provider: "docker", docker: { memoryMb: 2048 }, dockerHost: { name: "build-2", lastCheck: null } });
  assert.equal(info.where, "Docker on build-2");
  assert.equal(info.arch, null);
});

t("a machine you run: where only", () => {
  assert.deepEqual(machineInfo({ ...base, provider: "adopted", serverType: null, ramGb: null }), {
    os: null, arch: null, where: "A machine you run", cpus: null, memoryGb: null, diskGb: null, limits: false,
  });
});

console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
process.exit(fails ? 1 : 0);
