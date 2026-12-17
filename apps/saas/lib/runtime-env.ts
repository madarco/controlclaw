/**
 * Whether this process is production.
 *
 * `VERCEL_ENV` is the primary test, because that is how the rest of the app decides what production
 * is (`agentSecuredDefault`, `resolveAnsibleSource`). It is not enough on its own: it only exists
 * when the Vercel project exposes system environment variables, and it does not exist at all outside
 * Vercel — `next start` in the Dockerfile, a self-hosted control plane, a one-off script. Off Vercel, `NODE_ENV` decides instead.
 */
export function isProductionRuntime(): boolean {
  if (process.env.VERCEL_ENV) return process.env.VERCEL_ENV === "production";
  return process.env.NODE_ENV === "production";
}

/** The deployment's name for a subject line: `production`, `preview`, `development`, `local`. */
export function runtimeEnvironmentName(): string {
  return process.env.VERCEL_ENV || process.env.NODE_ENV || "local";
}

/** `VERCEL_ENV`, `SELF_HOSTED`, `SELF_HOSTED_DEV`. */
type DeploymentEnv = Record<string, string | undefined>;

/**
 * A console the owner runs on their own machines (docs/plans/oss-fleet-management.md), with
 * `SELF_HOSTED=true`. Never true on Vercel production, whatever the env says: the cloud must not be
 * talked into the self-hosted behaviour by one stray variable.
 */
export function isSelfHosted(env: DeploymentEnv = process.env): boolean {
  return env.VERCEL_ENV !== "production" && env.SELF_HOSTED === "true";
}

/**
 * A self-hosted console run by somebody developing the Ansible role or the console itself
 * (`SELF_HOSTED_DEV=true` on top of `SELF_HOSTED=true`). It honours the dev switches, and every
 * console page says so (`SelfHostedDevBanner`).
 */
export function isSelfHostedDev(env: DeploymentEnv = process.env): boolean {
  return isSelfHosted(env) && env.SELF_HOSTED_DEV === "true";
}

/**
 * Whether the dev-only switches (`ALLOW_UNSECURED_AGENTS`, `HCLOUD_SSH_KEYS`, `AGENT_SSH_DEBUG`,
 * `DEV_*ANSIBLE*`, `USE_CANDIDATE_BASE_IMAGE`, the ready pool's test image, ...) are refused.
 *
 * True on Vercel production, exactly as the old `VERCEL_ENV === "production"` test, and on a
 * self-hosted console unless it is a dev one. A self-hosted console has no `VERCEL_ENV`, so before
 * this it counted as a developer's machine and honoured every one of those switches.
 *
 * Not the same question as `isProductionRuntime()`, which falls back to `NODE_ENV` off Vercel and so
 * is true for any `next start`, the CI e2e build included, where the dev switches must keep working.
 */
export function isProductionDeployment(env: DeploymentEnv = process.env): boolean {
  if (env.VERCEL_ENV === "production") return true;
  return isLockedSelfHosted(env);
}

/**
 * A self-hosted console that is not a dev one: it refuses every dev switch, including the two the
 * cloud still honours everywhere (`ENABLE_MITM_PROVISIONING=false`, `ENABLE_DISK_ENCRYPTION=false`).
 * Never true in the cloud.
 */
export function isLockedSelfHosted(env: DeploymentEnv = process.env): boolean {
  return isSelfHosted(env) && !isSelfHostedDev(env);
}

const warned = new Set<string>();

/**
 * Whether a switch that turns a protection off (`<name>=false`) applies here. In the cloud it applies
 * as it always has. A locked self-hosted console ignores it and says so once per process.
 */
export function protectionOffSwitch(name: string, env: DeploymentEnv = process.env): boolean {
  if (env[name] !== "false") return false;
  if (!isLockedSelfHosted(env)) return true;
  if (!warned.has(name)) console.error(`${name}=false is set on a self-hosted console; ignoring it`);
  warned.add(name);
  return false;
}
