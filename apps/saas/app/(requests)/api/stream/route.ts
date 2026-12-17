import { NextResponse } from "next/server";
import { and, eq, gt } from "drizzle-orm";
import { getSessionIfExists } from "@/lib/auth";
import { db } from "@/lib/db";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { permissionBus, type PermissionBusMessage } from "@/app/(requests)/lib/permission-bus";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

/** How often a stream asks the database for changes the in-process bus could not have seen. */
export const STREAM_POLL_MS = 2000;
/** A bus message and a poll hit for the same change within this window are one message. */
const DEDUPE_MS = 60_000;

/**
 * Server-Sent Events stream of permission-request changes for the caller's org. Emits a `hello`
 * event on connect, then `created` / `resolved` messages.
 *
 * Two sources feed it. The in-process bus delivers a change at once when the request was created
 * or resolved by this same Node process. Because production runs several instances, the stream
 * also polls `permission_request` for rows updated since its last look, so a change made on
 * another instance (or by a box calling the bridge) arrives within STREAM_POLL_MS. Both paths
 * are deduped by (id, status) so a tab never sees the same change twice.
 *
 * Heartbeat every 25s keeps the connection alive through proxies; the browser reconnects when
 * the function's duration cap ends the stream.
 */
export async function GET(request: Request) {
  const session = await getSessionIfExists();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const orgId = session.organizationId;

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let cleanup: () => void = () => {};
      // (id:status) → when it was sent; entries older than DEDUPE_MS are dropped on each poll.
      const sent = new Map<string, number>();
      let since = new Date();
      let polling = false;

      const safeEnqueue = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          // enqueue throws once the consumer disconnects in a way the abort signal didn't catch
          // (e.g. proxy timeouts, abrupt TCP RST). Tear down so nothing leaks.
          cleanup();
        }
      };
      const sendOnce = (msg: PermissionBusMessage) => {
        const key = `${msg.id}:${msg.type === "resolved" ? msg.status : "pending"}`;
        if (sent.has(key)) return;
        sent.set(key, Date.now());
        safeEnqueue(`data: ${JSON.stringify(msg)}\n\n`);
      };

      safeEnqueue(`data: ${JSON.stringify({ type: "hello", orgId })}\n\n`);

      const unsubscribe = permissionBus.subscribe(orgId, sendOnce);
      const heartbeat = setInterval(() => safeEnqueue(`: ping\n\n`), 25_000);

      const poll = async () => {
        if (closed || polling) return;
        polling = true;
        try {
          const rows = await db
            .select({
              id: permissionRequest.id,
              status: permissionRequest.status,
              updatedAt: permissionRequest.updatedAt,
            })
            .from(permissionRequest)
            .where(and(eq(permissionRequest.organizationId, orgId), gt(permissionRequest.updatedAt, since)))
            .limit(200);
          for (const r of rows) {
            if (r.updatedAt > since) since = r.updatedAt;
            if (r.status === "pending") sendOnce({ type: "created", id: r.id });
            else if (r.status === "approved" || r.status === "denied" || r.status === "expired")
              sendOnce({ type: "resolved", id: r.id, status: r.status });
          }
          const cutoff = Date.now() - DEDUPE_MS;
          for (const [k, t] of sent) if (t < cutoff) sent.delete(k);
        } catch {
          // transient DB error: the next poll retries
        } finally {
          polling = false;
        }
      };
      const poller = setInterval(() => void poll(), STREAM_POLL_MS);

      cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        clearInterval(poller);
        unsubscribe();
        try {
          controller.close();
        } catch {
          // already closed
        }
      };

      request.signal.addEventListener("abort", cleanup);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
