"use client";

import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { orpc } from "@/lib/orpc.client";
import { resumeTourStep, TOUR_STEPS } from "../lib/tour-steps";
import { TourCard } from "./TourCard";
import { TourSpotlight } from "./TourSpotlight";

/** Injectable so the demo page and the e2e tests can drive the tour without writing to the DB. */
export type TourApi = {
  setStep: (step: number) => Promise<unknown>;
  /** `skipped`: closed with Skip tour before the last step. */
  complete: (outcome?: { skipped: boolean }) => Promise<unknown>;
  /** The tour was shown, at this step (the sign-up funnel's "tour started"). */
  shown?: (step: number) => Promise<unknown>;
};

const liveApi: TourApi = {
  setStep: (step) => orpc.tour.setStep({ step }),
  complete: (outcome) => orpc.tour.complete(outcome ?? {}),
  shown: (step) => orpc.tour.shown({ step }),
};

export interface ConsoleTourProps {
  /** Index to resume at, from `user.preferences.tour`. */
  initialStep: number;
  api?: TourApi;
  /**
   * Demo only: pins every step to this pathname and skips the navigation between them, so the
   * whole tour can be played on one page.
   */
  route?: string;
}

/**
 * The guided walkthrough a new owner lands in after onboarding, while their box is still being
 * built. Mounted by the console shell, so a step whose `next.href` changes page keeps the tour going.
 */
export function ConsoleTour({
  initialStep,
  api = liveApi,
  route,
}: ConsoleTourProps) {
  const [step, setStep] = useState(() => resumeTourStep(initialStep));
  const [done, setDone] = useState(false);
  const pathname = usePathname();
  const router = useRouter();

  const finish = useCallback(
    (skipped: boolean) => {
      setDone(true);
      // Fire and forget: a failed write only means the tour shows again, which is not worth blocking
      // the UI for.
      void api.complete({ skipped }).catch(() => {});
    },
    [api],
  );

  // Once per mount: the funnel's "tour started". The ref keeps React's second effect run (strict
  // mode) from sending it twice at the same moment, which the server's "once" cannot catch.
  const shownSent = useRef(false);
  useEffect(() => {
    if (shownSent.current) return;
    shownSent.current = true;
    void api.shown?.(initialStep).catch(() => {});
  }, [api, initialStep]);

  const current = TOUR_STEPS[step];

  const advance = useCallback(() => {
    if (!current) return;
    const next = step + 1;
    if (next >= TOUR_STEPS.length) return finish(false);
    setStep(next);
    void api.setStep(next).catch(() => {});
    if (current.next.href && !route) router.push(current.next.href);
  }, [api, current, finish, route, router, step]);

  if (done || !current) return null;
  // Quiet on any page this step does not belong to — including the model-providers page the
  // fourth step links to, so the user can look around and come back.
  if (!route && pathname !== current.route) return null;

  return (
    <TourSpotlight anchor={current.anchor} side={current.side} stepKey={current.id} label={current.title}>
      <TourCard
        icon={current.icon}
        title={current.title}
        body={current.body}
        cta={current.cta}
        index={step}
        total={TOUR_STEPS.length}
        closeLabel="Skip tour"
        onClose={() => finish(true)}
        nextLabel={current.next.label}
        onNext={advance}
      />
    </TourSpotlight>
  );
}
