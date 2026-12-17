// Sentry on the client, for every page the browser loads.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";
import { initBotId } from "botid/client/core";
import { BOTID_PROTECTED_ROUTES } from "@/app/(auth)/lib/human-check.shared";
import { sentryEnabled } from "@/lib/e2e-build";
import { SENTRY_DATA_COLLECTION } from "@/lib/sentry-data-collection";

Sentry.init({
  // The cloud's project, from the environment (NEXT_PUBLIC_: the browser's copy is fixed at build time).
  // Unset, nothing is sent: a self-hosted console and the open source build have none.
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN || undefined,
  enabled: sentryEnabled,

  // Session replay only when something breaks, and masked when it does (T-67). The console renders
  // whatever an agent is doing — a chat, a file, a terminal, a live browser — so an unmasked replay of
  // a random 10% of sessions was a copy of a customer's work arriving here. `replaysSessionSampleRate:
  // 0` is what turns that off; the masking is what makes the remaining error replays safe to keep, and
  // an error replay is the one that is actually worth having.
  integrations: [
    Sentry.replayIntegration({ maskAllText: true, maskAllInputs: true, blockAllMedia: true }),
    // `log` is deliberately not in this list. It was, and on the console a console.log can carry a
    // model response or a file an agent is working on straight into an error tracker. Warnings and
    // errors are what a tracker is for.
    Sentry.consoleLoggingIntegration({ levels: ["warn", "error"] }),
  ],

  tracesSampleRate: 1,

  replaysSessionSampleRate: 0,
  replaysOnErrorSampleRate: 1.0,

  // No IP addresses, no headers, no cookies, no request bodies attached to an event (T-67).
  // An error still carries its stack, its message and the tags we set ourselves.
  dataCollection: SENTRY_DATA_COLLECTION,
});

// BotID on the sign-up and sign-in calls: the browser attaches its proof, the server's sign-up check
// reads it (lib/auth.human-check.ts, docs/features/sign-up.md). It loads nothing under `next dev`.
initBotId({ protect: BOTID_PROTECTED_ROUTES });

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
