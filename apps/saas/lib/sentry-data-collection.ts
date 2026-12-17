/**
 * What Sentry is allowed to attach to an event, in one place because three `Sentry.init` calls
 * (client, server, edge) have to agree on it.
 *
 * Sentry 11 replaced `sendDefaultPii` with `dataCollection`, and **flipped the default**: leaving
 * it unset now collects cookies, request and response bodies, database query text and GenAI
 * inputs and outputs. That is the opposite of what T-67 decided, so the baseline is spelled out
 * here rather than left to the SDK. The values reproduce what `sendDefaultPii: false` did on
 * Sentry 10, so upgrading changes nothing about what leaves a customer's console.
 *
 * https://docs.sentry.io/platforms/javascript/configuration/options/#dataCollection
 */

/** Header and query-parameter names Sentry 10 scrubbed for us; kept verbatim. */
const SENSITIVE = ["forwarded", "-ip", "remote-", "via", "-user"];

export const SENTRY_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: {
    request: { deny: SENSITIVE },
    response: { deny: SENSITIVE },
  },
  httpBodies: [],
  urlQueryParams: { deny: SENSITIVE },
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  graphQL: { document: false, variables: false },
};
