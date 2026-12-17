import { z } from "zod";

export const listRecentEventsInputSchema = z.object({
  limit: z.number().int().min(1).max(50).optional().default(10),
});

export type ListRecentEventsInput = z.infer<typeof listRecentEventsInputSchema>;
