/**
 * The request header `proxy.ts` uses to tell a server component which path it is rendering.
 *
 * Next.js does not give a layout its pathname, and the two-factor requirement gate needs it: the
 * gate lives in `ConsoleLayout`, which wraps both `/dashboard` and `/settings`, and it has to let
 * the page that turns two-factor on through or it traps the very people it is redirecting.
 *
 * Its own file because both the Edge proxy and Node server components import it, and neither
 * should have to pull in the other's module graph for one string.
 *
 * It is set by our proxy on every console request, replacing whatever a client sent, so a request
 * cannot smuggle its own value in. Even so it decides only which redirect to consider — never who
 * anybody is or what they may do.
 */
export const CONSOLE_PATHNAME_HEADER = "x-cc-pathname";
