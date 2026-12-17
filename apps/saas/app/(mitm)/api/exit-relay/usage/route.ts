import { timingSafeEqual } from "node:crypto";
import { applyUsageBatch } from "../../../lib/exit-allowance.server";
import { EXIT_USAGE_MAX_REPORTS, exitUsageBodySchema } from "../../../lib/exit-allowance.schema";

/**
 * What a residential relay reports and what it gets back
 * (docs/features/residential-exit.md, packages/exit-relay).
 *
 * The relay is not a box and has no per-organization identity, so this is a shared secret between
 * the platform and its own relays — the tokens that identify an organization are the customers'
 * and are checked on the relay, never here.
 *
 * Idempotent: each report carries the relay's own key and is applied once, so a relay whose reply
 * went missing retries the same batch and the customer is charged for it once. The reply is every
 * named organization's remaining bytes and any token id the relay must now refuse. That reply is
 * the relay's whole authority to serve traffic, so an organization this route cannot answer for
 * is an organization whose connections are refused.
 */

export const dynamic = "force-dynamic";

function authorized(request: Request): boolean {
  const secret = process.env.EXIT_RELAY_METERING_SECRET;
  if (!secret) return false;
  const given = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!given) return false;
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(secret, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(request: Request) {
  if (!authorized(request)) return Response.json({ error: "Unauthorized" }, { status: 401 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Bad request" }, { status: 400 });
  }
  const parsed = exitUsageBodySchema.safeParse(body);
  if (!parsed.success) return Response.json({ error: "Bad request" }, { status: 400 });
  // 503 and not 400: an over-size batch is a relay that needs to chunk harder, and a 4xx tells it
  // to throw the batch away. Bytes a customer moved must never be dropped because we said "no".
  if (parsed.data.reports.length > EXIT_USAGE_MAX_REPORTS) {
    console.error("[exit-relay] an over-size batch was turned away", { relay: parsed.data.relay, reports: parsed.data.reports.length });
    return Response.json({ error: `At most ${EXIT_USAGE_MAX_REPORTS} reports a call` }, { status: 503 });
  }

  try {
    const orgs = await applyUsageBatch(parsed.data.relay, parsed.data.reports, parsed.data.refresh);
    return Response.json({ orgs });
  } catch (error) {
    // A 5xx is what tells the relay to keep the batch and try again with the same keys.
    console.error("[exit-relay] usage batch failed", { relay: parsed.data.relay, reports: parsed.data.reports.length, error });
    return Response.json({ error: "Could not record usage" }, { status: 503 });
  }
}
