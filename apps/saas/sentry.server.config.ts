// This file configures the initialization of Sentry on the server.
// The config you add here will be used whenever the server handles a request.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";
import { sentryEnabled } from "@/lib/e2e-build";
import { SENTRY_DATA_COLLECTION } from "@/lib/sentry-data-collection";
import { scrubSentryBreadcrumb, scrubSentryEvent } from "@/lib/sentry-scrub";

Sentry.init({
  // The cloud's project, from the environment (NEXT_PUBLIC_: the browser's copy is fixed at build time).
  // Unset, nothing is sent: a self-hosted console and the open source build have none.
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN || undefined,
  enabled: sentryEnabled,

  // Define how likely traces are sampled. Adjust this value in production, or use tracesSampler for greater control.
  tracesSampleRate: 1,

  // No IP addresses, no headers, no cookies, no request bodies attached to an event (T-67).
  // An error still carries its stack, its message and the tags we set ourselves.
  dataCollection: SENTRY_DATA_COLLECTION,

  // Drizzle puts every query parameter in its error message; cut them off before an event or a
  // breadcrumb leaves the process (lib/sentry-scrub.ts).
  beforeSend: scrubSentryEvent,
  beforeBreadcrumb: scrubSentryBreadcrumb,
});
