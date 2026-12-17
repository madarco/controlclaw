import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

type Push = { branch: "main" | "next"; sha: string };

/** Read the original bytes: re-serializing JSON changes GitHub's signature. */
export async function handleAnsiblePush(request: Request, send: (push: Push, delivery: string | null) => Promise<unknown>, secret = process.env.ANSIBLE_WEBHOOK_SECRET) {
  if (!secret?.trim()) {
    console.error("[base-image] ANSIBLE_WEBHOOK_SECRET is not set");
    return new Response("Webhook is not configured", { status: 503 });
  }
  const body = Buffer.from(await request.arrayBuffer());
  const signature = request.headers.get("x-hub-signature-256");
  const expected = createHmac("sha256", secret).update(body).digest();
  if (!signature || !/^sha256=[0-9a-f]{64}$/.test(signature) ||
      !timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))) {
    return new Response("Invalid signature", { status: 401 });
  }
  const kind = request.headers.get("x-github-event");
  if (kind === "ping") return Response.json({ ok: true });
  if (kind !== "push") return Response.json({ ignored: true });
  let payload;
  try { payload = JSON.parse(body.toString("utf8")); } catch {
    return new Response("Invalid JSON", { status: 400 });
  }
  const parsed = z.object({
    repository: z.object({ full_name: z.string() }), ref: z.string(),
    after: z.string().optional(), deleted: z.boolean().optional(),
  }).safeParse(payload);
  if (!parsed.success) return new Response("Invalid payload", { status: 400 });
  payload = parsed.data;
  if (payload?.repository?.full_name !== "madarco/controlclaw-ansible" ||
      !["refs/heads/main", "refs/heads/next"].includes(payload?.ref) || payload?.deleted) {
    return Response.json({ ignored: true });
  }
  if (typeof payload.after !== "string" || !/^[0-9a-f]{40}$/.test(payload.after) || /^0+$/.test(payload.after)) {
    return new Response("Invalid commit", { status: 400 });
  }
  await send({ branch: payload.ref === "refs/heads/main" ? "main" : "next", sha: payload.after }, request.headers.get("x-github-delivery"));
  return Response.json({ accepted: true }, { status: 202 });
}
