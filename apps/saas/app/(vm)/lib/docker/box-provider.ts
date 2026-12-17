/**
 * The provider seam (docs/plans/docker-provider.md §6), Docker's side only in this round: Hetzner
 * stays where it is, so production does not change. A Hetzner provider behind the same interface is
 * stage F2's second half.
 *
 * Refs are strings: a Docker container's name. The caller keeps them on `vm.docker`.
 */
export type BoxState = "running" | "stopped" | "starting" | "missing";

export interface BoxInfo {
  ref: string;
  state: BoxState;
  /** The box's address on its organization's private network. */
  privateIp: string | null;
  memoryMb: number | null;
}

export interface BoxProvider {
  readonly id: "docker";
  capabilities(): { snapshots: boolean; diskSize: boolean; publicIp: boolean; dockerInside: boolean };
  getServer(ref: string): Promise<BoxInfo>;
  power(ref: string, op: "on" | "off" | "reboot"): Promise<void>;
  /** Memory and CPUs on Docker; no restart. */
  resize(ref: string, memoryMb: number, cpus: number): Promise<void>;
  /** Removes the box, only if its labels say this install made it for this row. */
  deleteServer(ref: string): Promise<void>;
  /** The box's only way out is the firewall (on) or it may also reach the internet (off, first boot). */
  egressLock(ref: string, on: boolean): Promise<void>;
  /** Runs a command in the box, only if its labels say it is this row's box. */
  exec(ref: string, argv: string[], stdin?: string, timeoutMs?: number): Promise<{ code: number; stdout: string; stderr: string }>;
}
