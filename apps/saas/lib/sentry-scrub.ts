/**
 * Keeping query parameters out of Sentry.
 *
 * Drizzle's error message is `Failed query: <sql>\nparams: <every bound value>`. Sentry stores that
 * message as the exception value, the issue title and, when the error is logged, a console
 * breadcrumb. On 2026-11-20 (Sentry 7858671138) that was a box's sealed disk recovery blob and its
 * public keys; elsewhere it could be token hashes or other secrets.
 *
 * The SQL text is kept: it is what makes the error useful, and it carries no values (Drizzle binds
 * every value as a parameter). Everything from `params:` onward is cut, to the end of the string,
 * because a parameter can itself contain newlines (a PEM key does), so there is no safe place to stop
 * earlier.
 *
 * `beforeSend` is the pass that matters. By the time it runs, Sentry has already normalized the
 * breadcrumbs' data, `extra` and `contexts` to plain JSON, so a logged `DrizzleQueryError` is an
 * object with `message`, `stack`, `query` and `params` keys, and walking plain objects reaches all of
 * it. `beforeBreadcrumb` runs earlier, on the raw values, and only cleans the text it can see.
 *
 * Used by the server and edge `Sentry.init` calls. The browser never sees a Drizzle error: a server
 * error reaches it as a digest.
 */
import type { Breadcrumb, ErrorEvent } from "@sentry/nextjs";

const MARKER = "Failed query: ";
const DRIZZLE_PARAMS = /(Failed query: [\s\S]*?)\s*\bparams: [\s\S]*/;
const REMOVED = "[removed]";

/** `text` with the parameters of any Drizzle "Failed query:" message cut off. */
export function scrubQueryParams(text: string): string {
  if (!text.includes(MARKER)) return text;
  return text.replace(DRIZZLE_PARAMS, (_match, query: string) => `${query}\nparams: ${REMOVED}`);
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The same for a JSON-like value: strings, and arrays and plain objects of them. An object whose
 * `message` is a Drizzle error (a serialized `DrizzleQueryError`) also loses its `params` key, which
 * holds the values on their own. Anything else (an Error, a class instance) is left for Sentry to
 * normalize; `beforeSend` sees it again as plain JSON.
 */
function scrubValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return scrubQueryParams(value);
  if (value === null || typeof value !== "object") return value;
  if (depth > 12) return REMOVED;
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, depth + 1));
  if (!isPlainObject(value)) return value;
  const drizzle = typeof value.message === "string" && value.message.includes(MARKER);
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, drizzle && key === "params" ? REMOVED : scrubValue(item, depth + 1)]),
  );
}

/** `beforeSend`: every exception in the chain, the message, the log entry, extra, contexts, tags, breadcrumbs. */
export function scrubSentryEvent(event: ErrorEvent): ErrorEvent {
  for (const exception of event.exception?.values ?? []) {
    if (exception.value) exception.value = scrubQueryParams(exception.value);
  }
  if (event.message) event.message = scrubQueryParams(event.message);
  if (event.logentry) {
    if (event.logentry.message) event.logentry.message = scrubQueryParams(event.logentry.message);
    if (event.logentry.params) event.logentry.params = scrubValue(event.logentry.params) as unknown[];
  }
  if (event.extra) event.extra = scrubValue(event.extra) as typeof event.extra;
  if (event.contexts) event.contexts = scrubValue(event.contexts) as typeof event.contexts;
  if (event.tags) event.tags = scrubValue(event.tags) as typeof event.tags;
  if (event.breadcrumbs) event.breadcrumbs = event.breadcrumbs.map(scrubSentryBreadcrumb);
  return event;
}

/** `beforeBreadcrumb`: a console breadcrumb has the text in `message` and the arguments in `data`. */
export function scrubSentryBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  if (breadcrumb.message) breadcrumb.message = scrubQueryParams(breadcrumb.message);
  if (breadcrumb.data) breadcrumb.data = scrubValue(breadcrumb.data) as typeof breadcrumb.data;
  return breadcrumb;
}
