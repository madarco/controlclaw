import { createPublicKey, verify, X509Certificate } from "node:crypto";
import { z } from "zod";

/** Enrollment may carry only public box identity. No arbitrary telemetry or secret fields. */
export const poolPublicFactsSchema = z.object({
  vmPublicKey: z.string().max(150).refine((key) => {
    try { return /^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----\n?$/.test(key) && createPublicKey(key).asymmetricKeyType === "ed25519"; } catch { return false; }
  }),
  tangThumbprint: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
  ca: z.object({ cert: z.string().max(8192), signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/) }).strict().optional(),
}).strict().refine((facts) => {
  if (!facts.ca) return true;
  try {
    return /^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\n?$/.test(facts.ca.cert) && new X509Certificate(facts.ca.cert).ca &&
      verify(null, Buffer.from(facts.ca.cert), facts.vmPublicKey, Buffer.from(facts.ca.signature, "base64"));
  } catch { return false; }
});
