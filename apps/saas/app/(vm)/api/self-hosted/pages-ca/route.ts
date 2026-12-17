import { getSessionIfExists } from "@/lib/auth";
import { isSelfHosted } from "@/lib/runtime-env";
import { consoleCa } from "@/app/(vm)/lib/docker/console-private.server";

/**
 * The console's pages CA, as a certificate file to add to this machine's trust store (Agents' pages:
 * Only this machine). A certificate is public, but only a signed-in member of a self-hosted console
 * gets it: nothing is made for a passer-by.
 */
export async function GET() {
  // Only the console in its container keeps these CAs (`/data/ca`, made at its start).
  if (!isSelfHosted() || !process.env.CC_CONSOLE_CONTAINER?.trim()) return new Response(null, { status: 404 });
  const session = await getSessionIfExists().catch(() => null);
  if (!session) return Response.json({ error: "Sign in first." }, { status: 401 });
  try {
    const ca = await consoleCa("pages");
    return new Response(ca.certPem, {
      headers: {
        "Content-Type": "application/x-pem-file",
        "Content-Disposition": 'attachment; filename="controlclaw-pages-ca.pem"',
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error("[console-ca] could not read the pages CA", error);
    return Response.json({ error: "This console could not read its certificate authority." }, { status: 500 });
  }
}
