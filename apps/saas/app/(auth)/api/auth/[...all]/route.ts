import { auth } from "@/lib/auth"; // path to your auth file
import { toNextJsHandler } from "better-auth/next-js";
import { admin } from "@/lib/admin/server";

const handlers = toNextJsHandler(auth);

export const GET = handlers.GET;

/**
 * better-auth's handler, plus the sign-up funnel's cookie when the sign-up check started a new
 * journey (docs/features/signup-funnel.md). Set here because a cookie set by a hook is dropped when the
 * check refuses the call, and the retry has to land on the same journey.
 */
export async function POST(request: Request): Promise<Response> {
  return admin.withJourneyCookie(request, await handlers.POST(request));
}
