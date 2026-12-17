import { z } from "zod";
export const updateWindowSchema = z.object({
  windowStartHour: z.number().int().min(0).max(23),
  windowHours: z.number().int().min(1).max(12),
  timezone: z
    .string()
    .min(1)
    .max(100)
    .refine((zone) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: zone }).format();
        return true;
      } catch {
        return false;
      }
    }, "Choose a valid time zone"),
});
export const autoUpdateChangeSchema = z.object({ changeId: z.string().min(1) });
export const autoUpdateConfirmSchema = autoUpdateChangeSchema.extend({
  code: z.string().trim().min(4).max(16),
});
