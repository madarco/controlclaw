import { signupRequestInput } from "@/app/(auth)/lib/signup-request.schema";
import { createSignupRequest } from "@/app/(auth)/lib/signup-request.server";

export const runtime = "nodejs";

/**
 * An agent starts a sign-up for a person (`docs/features/sign-up.md`). No account and no token: the
 * answer is a link the person opens, and the same link goes to their inbox with a secret. Nothing is
 * created until the person presses Create my account. Limited per network and per address.
 *
 * Same tool on MCP: `/api/mcp/signup` (`signup_request`).
 */
export async function POST(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, error: "invalid", message: "Send JSON: { email, name, requestedBy? }" }, { status: 400 });
  }
  const input = signupRequestInput.safeParse(body);
  if (!input.success)
    return Response.json({ ok: false, error: "invalid", message: "Send a valid email and a name." }, { status: 400 });

  const result = await createSignupRequest({ ...input.data, source: "agent", headers: request.headers });
  return Response.json(result, { status: result.ok ? 201 : result.error === "closed" ? 403 : 429 });
}
