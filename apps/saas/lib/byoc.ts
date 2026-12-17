import { isSelfHosted } from "@/lib/runtime-env";

/**
 * Whether this console adopts machines it did not create (docs/plans/byoc.md): the Add a firewall /
 * agent you run flows, `POST /api/vm-agent/adopt` and the `adopt.*` procedures.
 *
 * `BYOC_ENABLED=true` or `false` decides. Left unset, it is on for a self-hosted console
 * (`SELF_HOSTED=true`) and off in the cloud, which turns it on once the Rust release that adopts is
 * out. An organization that already has adopted boxes keeps working when it is off: only the Add
 * flows and the adopt endpoint are gated.
 */
export function byocEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const set = env.BYOC_ENABLED?.trim().toLowerCase();
  if (set === "true") return true;
  if (set === "false") return false;
  return isSelfHosted(env as Parameters<typeof isSelfHosted>[0]);
}
