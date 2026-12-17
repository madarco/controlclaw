import { z } from "zod";

/**
 * Whether the org's traffic goes through its proxy (mitm) box.
 *
 * - `active`: the mitm box is running; secured agents' egress is inspected and logged.
 * - `starting`: a mitm box exists but is not running yet (first secured agent provisioning).
 * - `inactive`: the org has agents but no mitm box: every agent is an unsecured dev box.
 * - `none`: no agents yet, so no proxy either.
 */
export const firewallStateSchema = z.enum(["active", "starting", "inactive", "none"]);
export type FirewallState = z.infer<typeof firewallStateSchema>;
