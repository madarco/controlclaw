import * as z from "zod";

export const storageVmSchema = z.object({ vmId: z.string().min(1).max(100) });

/** The size asked for, in GiB. The box accepts one to four digits and checks it against its own limit. */
export const growStorageSchema = z.object({
  vmId: z.string().min(1).max(100),
  targetGb: z.number().int().min(1).max(9999),
});

export type GrowStorageInput = z.infer<typeof growStorageSchema>;
