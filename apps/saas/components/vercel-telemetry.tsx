"use client";

import { Analytics } from "@vercel/analytics/next";
import { SpeedInsights } from "@vercel/speed-insights/next";
import { withoutToken } from "@/lib/token-pages";

/** Vercel Analytics and Speed Insights, with the token dropped from the pages that carry one (`lib/token-pages.ts`). */
export function VercelTelemetry() {
  return (
    <>
      <Analytics beforeSend={(event) => ({ ...event, url: withoutToken(event.url) })} />
      <SpeedInsights beforeSend={(event) => ({ ...event, url: withoutToken(event.url) })} />
    </>
  );
}
