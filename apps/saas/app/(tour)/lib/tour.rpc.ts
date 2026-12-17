import { authedProcedure } from "@/lib/orpc";
import { getUserPreferences, setUserPreferences } from "@/lib/user-preferences";
import { recordSignupStep } from "@/lib/admin/server";
import { TOUR_STEPS } from "./tour-steps";
import { completeTourSchema, setTourStepSchema } from "./tour.schema";

/** The sign-up funnel's record of the tour (docs/features/signup-funnel.md). Never throws. */
function recordTour(step: "tour_started" | "tour_step" | "tour_finished" | "tour_skipped", session: { userId: string; organizationId: string }, detail?: Record<string, unknown>, once = false) {
  return recordSignupStep(step, { userId: session.userId, organizationId: session.organizationId, detail, once });
}

/** The tour was shown. Only for the funnel: the first one counts. */
const shown = authedProcedure.input(setTourStepSchema).handler(async ({ input, context }) => {
  const prefs = await getUserPreferences(context.session.userId);
  if (!prefs.tour?.completedAt && input.step === 0) await recordTour("tour_started", context.session, {}, true);
  return { ok: true as const };
});

/** Remember how far the user got, so a reload resumes the tour instead of restarting it. */
const setStep = authedProcedure
  .input(setTourStepSchema)
  .handler(async ({ input, context }) => {
    const prefs = await getUserPreferences(context.session.userId);
    if (prefs.tour?.completedAt) return { ok: true as const };
    await setUserPreferences(context.session.userId, {
      tour: { step: input.step },
    });
    await recordTour("tour_step", context.session, { step: input.step, id: TOUR_STEPS[input.step]?.id ?? null }, true);
    return { ok: true as const };
  });

/** Finished or skipped — either way the tour never shows again for this user. */
const complete = authedProcedure.input(completeTourSchema).handler(async ({ input, context }) => {
  const prefs = await getUserPreferences(context.session.userId);
  await setUserPreferences(context.session.userId, {
    tour: {
      step: prefs.tour?.step ?? 0,
      completedAt: new Date().toISOString(),
    },
  });
  if (!prefs.tour?.completedAt) {
    await recordTour(input?.skipped ? "tour_skipped" : "tour_finished", context.session, { step: prefs.tour?.step ?? 0 });
  }
  return { ok: true as const };
});

export const tourRouter = { shown, setStep, complete };
