import * as z from "zod";

export const vmConfigResponseSchema = z.object({
  tailscaleEnabled: z.boolean(),
  tailscaleAuthKey: z.string().nullable(),
});

export type VmConfigResponse = z.infer<typeof vmConfigResponseSchema>;
