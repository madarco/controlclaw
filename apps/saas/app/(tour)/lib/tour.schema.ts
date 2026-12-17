import * as z from "zod";

/** Where a user is in the console tour. Stored on `user.preferences.tour`. */
export type TourState = {
  /** Index into `TOUR_STEPS`. */
  step: number;
  /** ISO-8601; set when the tour is finished or skipped. Present means: never show it again. */
  completedAt?: string;
};

export const setTourStepSchema = z.object({
  step: z.coerce.number().int().min(0).max(50),
});
export type SetTourStepInput = z.infer<typeof setTourStepSchema>;

export const completeTourSchema = z
  .object({
    /** Closed with Skip tour instead of finished. Absent on calls from before it existed. */
    skipped: z.boolean().optional(),
  })
  .optional();
