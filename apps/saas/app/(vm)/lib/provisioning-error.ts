/**
 * The error provisioning throws when it refuses to build a box, split out so that modules which
 * only need to *throw* one do not have to import `provisioning.ts`.
 *
 * A leaf module, for the same reason `ansible-source.ts` is one. `disk-encryption.ts` raises this
 * and `provisioning.ts` calls into `disk-encryption.ts`, so keeping the class in `provisioning.ts`
 * made the two files import each other. That cycle was safe at runtime — the class was only
 * referenced inside function bodies — but it still dragged the whole provisioning module, and
 * through it `server-only`, into anything that touched disk encryption. `scripts/mitm-e2e.ts`
 * needs `luksVars` and cannot load `server-only`, which is what turned the cycle from untidy into
 * a thing that fails.
 */
export class ProvisioningError extends Error {}
