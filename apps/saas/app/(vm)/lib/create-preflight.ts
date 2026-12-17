import { isSelfHosted } from "@/lib/runtime-env";
import { consoleCallbackUrl } from "./callback-url";
import { getProxyIp } from "./hetzner";
import { ProvisioningError } from "./provisioning-error";
import { acmeEmailVars } from "./provisioning-vars";

/**
 * What every create checks before it writes a row or makes a server: the address boxes call back
 * and the ACME email. In the cloud neither can refuse (an invalid `ACME_EMAIL` aside, which the
 * cloud does not set). Returns the callback URL.
 *
 * The inert SSH key and the default firewall are made on first use by a self-hosted console
 * (`cloud-setup.server.ts`, called from `createServer`). What that needs from the owner, the proxy
 * address for the firewall's rules, is checked here, so a missing one refuses before a row exists.
 */
export function assertCreatePrerequisites(): string {
  const url = consoleCallbackUrl();
  acmeEmailVars();
  if (isSelfHosted() && !process.env.HCLOUD_FIREWALL_ID?.trim()) {
    try {
      getProxyIp();
    } catch (error) {
      throw new ProvisioningError("Set VM_PROXY_IP to your proxy box's address, then try again.", { cause: error });
    }
  }
  return url;
}
