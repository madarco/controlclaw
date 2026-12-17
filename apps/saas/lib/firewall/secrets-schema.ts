// The console's copy of a shape the firewall uses, moved here from the retired TS firewall
// agent. The firewall's own is rust/bins/mitm-agent/src/channels/secrets.rs: change both together.
import { z } from "zod";

// Environment variables that change execution or belong to another managed integration
// cannot be used for custom credentials.
export const secretName = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
  .refine(
    (name) =>
      !/^(?:PATH|HOME|SHELL|USER|LOGNAME|ENV|BASH_ENV|IFS|NODE_.*|LD_.*|OPENCLAW_.*|CONTROLCLAW_.*|AGENTMAIL_.*)$/.test(
        name,
      ),
    "Choose a custom credential name, not a system environment variable",
  );
const host = z
  .string()
  .max(253)
  .toLowerCase()
  .regex(
    /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
  );
export const secretLocation = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("header"),
    name: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,64}$/)
      .toLowerCase()
      .refine(
        (n) =>
          ![
            "host",
            "content-length",
            "transfer-encoding",
            "connection",
            "trailer",
            "upgrade",
          ].includes(n),
      ),
    prefix: z
      .string()
      .max(100)
      .regex(/^[\x20-\x7e]*$/)
      .default(""),
  }),
  z.object({
    kind: z.literal("query"),
    name: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
  }),
]);
export const secretRules = z.object({
  hosts: z.array(host).min(1).max(30),
  locations: z.array(secretLocation).min(1).max(20),
});
export const secretValue = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[\x20-\x7e]+$/, "Use a single-line printable credential");
export const secretSpec = z.object({
  name: secretName,
  rules: secretRules,
  vmIds: z.array(z.string().min(1).max(100)).max(100),
});
export const secretInput = z.discriminatedUnion("action", [
  secretSpec.extend({ action: z.literal("create"), value: secretValue }),
  secretSpec.extend({ action: z.literal("update") }),
  z.object({
    action: z.literal("replace"),
    name: secretName,
    value: secretValue,
  }),
  z.object({ action: z.literal("delete"), name: secretName }),
]);
export const secretMetadata = secretSpec.extend({
  pendingVmIds: z.array(z.string()).default([]),
});
export const secretSnapshot = z.object({ secrets: z.array(secretMetadata) });
export type SecretInput = z.infer<typeof secretInput>;
export type SecretSpec = z.infer<typeof secretSpec>;
export type SecretMetadata = z.infer<typeof secretMetadata>;
export function hostWithin(next: string, previous: string): boolean {
  return (
    next === previous ||
    (previous.startsWith("*.") &&
      next.endsWith(previous.slice(1)) &&
      next !== previous.slice(2))
  );
}
export function widens(previous: SecretSpec, next: SecretSpec): boolean {
  return (
    next.vmIds.some((id) => !previous.vmIds.includes(id)) ||
    next.rules.hosts.some(
      (h) => !previous.rules.hosts.some((old) => hostWithin(h, old)),
    ) ||
    next.rules.locations.some(
      (loc) =>
        !previous.rules.locations.some(
          (old) => JSON.stringify(loc) === JSON.stringify(old),
        ),
    )
  );
}
