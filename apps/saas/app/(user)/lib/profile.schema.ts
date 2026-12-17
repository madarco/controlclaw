import * as z from "zod";

export const updateProfileSchema = z.object({
  name: z.string().min(1, "Name can’t be empty").max(100, "Name can be at most 100 characters"),
});
