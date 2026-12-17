import { isSelfHosted } from "@/lib/runtime-env";
import { ProvisioningError } from "./provisioning-error";

// A plain address only. The box keeps it in a file a root shell script sources, so nothing a shell
// could read as syntax gets that far, even though the role quotes it too.
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

/**
 * The address Caddy registers its ACME account with (Let's Encrypt and ZeroSSL), as the role's
 * `caddy_acme_email`. Unset in the cloud: nothing is passed and the role keeps its default, ours.
 * A self-hosted console must name its own, or its certificates would be registered to us and their
 * expiry notices would reach us (docs/plans/own-cloud-key.md §1.4); it refuses the create instead.
 *
 * The role does not yet keep this var across updates (`cc-reprovision` rebuilds the vars from the
 * box's disk), so an update puts the default back until the role change ships.
 */
export function acmeEmailVars(env: Record<string, string | undefined> = process.env, optional = false): Record<string, string> {
  const email = env.ACME_EMAIL?.trim();
  if (email) {
    if (!EMAIL_RE.test(email)) throw new ProvisioningError(`ACME_EMAIL is not an email address: ${JSON.stringify(email)}.`);
    return { caddy_acme_email: email };
  }
  // `optional`: a box whose certificate the console signs (`.localhost` pages) asks no ACME server.
  if (isSelfHosted(env) && !optional) {
    throw new ProvisioningError("Set ACME_EMAIL to the address the agents' certificates are registered with, then try again.");
  }
  return {};
}

/** Both the cloud-init allocator and ready-pool handoff use these first-provision variables. */
export function firstProvisionVars(input: {
  role: "openclaw" | "mitm";
  vmId: string; organizationId: string; hostname: string; appUrl: string; bootstrapToken: string;
  saasPublicKey: string; proxyIp: string; firewallPrivateIp?: string; firewallPublicKey?: string;
  updatePin: Record<string, string>; encryption: Record<string, string>;
  /** The console signs this box's certificate (`.localhost` pages): no ACME email needed. */
  acmeOptional?: boolean;
}): Record<string, string> {
  const common = {
    vm_id: input.vmId, vm_hostname: input.hostname,
    vm_bootstrap_token: input.bootstrapToken, register_api_url: `${input.appUrl}/api/vm-agent/register`,
    saas_public_key: input.saasPublicKey, ready_api_url: `${input.appUrl}/api/vm-agent/ready`,
    ...input.updatePin, ...input.encryption, ...acmeEmailVars(process.env, input.acmeOptional),
  };
  return input.role === "mitm" ? {
    ...common, box_role: "mitm", controlclaw_url: input.appUrl,
    org_id: input.organizationId, mitm_private_subnet: "10.0.0.0/16",
  } : {
    ...common, box_role: "openclaw", proxy_ip: input.proxyIp,
    config_api_url: `${input.appUrl}/api/vm-agent/config`,
    mitm_box_private_ip: input.firewallPrivateIp ?? "", mitm_vm_public_key: input.firewallPublicKey ?? "",
  };
}
