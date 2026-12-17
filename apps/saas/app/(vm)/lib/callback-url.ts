import { isSelfHosted } from "@/lib/runtime-env";
import { ProvisioningError } from "./provisioning-error";

/** Where a cloud deployment's boxes call back when nothing is configured. */
const CLOUD_FALLBACK = "https://controlclaw.com";

type CallbackEnv = Record<string, string | undefined>;

/**
 * The console origin a new box calls back: `/register`, `/ready`, `/config`, `/provision`, and the
 * firewall's beat. It is written into the box's Ansible vars at create, and the box keeps it, so a
 * box made with a wrong one never reaches this console (docs/plans/own-cloud-key.md §3).
 *
 * `VM_CALLBACK_BASE_URL` first (local dev points it at a tunnel without moving `NEXT_PUBLIC_APP_URL`),
 * then `NEXT_PUBLIC_APP_URL`. In the cloud, nothing set still means `https://controlclaw.com`, as it
 * always has. A self-hosted console never falls back to our domain: its boxes would report to us. It
 * refuses the create instead, with the reason.
 */
export function consoleCallbackUrl(env: CallbackEnv = process.env): string {
  if (!isSelfHosted(env)) return env.VM_CALLBACK_BASE_URL ?? env.NEXT_PUBLIC_APP_URL ?? CLOUD_FALLBACK;
  const name = env.VM_CALLBACK_BASE_URL?.trim() ? "VM_CALLBACK_BASE_URL" : env.NEXT_PUBLIC_APP_URL?.trim() ? "NEXT_PUBLIC_APP_URL" : null;
  if (!name) {
    throw new ProvisioningError(
      "This console has no public address for new boxes to call back. Set VM_CALLBACK_BASE_URL to the https:// address the boxes can reach, then try again.",
    );
  }
  const configured = env[name]!.trim();
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new ProvisioningError(`${name} is not an address: ${JSON.stringify(configured)}. Set VM_CALLBACK_BASE_URL to the console's https:// address.`);
  }
  if (url.protocol !== "https:") {
    throw new ProvisioningError(`New boxes call back over HTTPS only, and ${name} (${configured}) is not https. Set VM_CALLBACK_BASE_URL to the console's https:// address.`);
  }
  // Boxes append `/api/vm-agent/...` to it and the console serves those at its root, so a path, a
  // query or credentials in the address could only send them somewhere else.
  if (!/^\/+$/.test(url.pathname) || url.search || url.hash || url.username || url.password) {
    throw new ProvisioningError(`${name} (${configured}) has more than an origin. Set VM_CALLBACK_BASE_URL to the console's address alone, such as https://console.example.com.`);
  }
  return url.origin;
}
