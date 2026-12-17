import "server-only";
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { organization } from "@/lib/db/schema/auth";
import { getSessionIfExists } from "@/lib/auth";
import { agentCountFor } from "@/app/(agents)/lib/agent-count.server";
import { resolvePlanForOrg } from "@/app/(agents)/lib/agent-quota.server";
import type { ChatwootConfig, ChatwootUser } from "./chatwoot";

/**
 * Chatwoot's identity validation: the hash it expects next to `setUser`, keyed with the inbox's HMAC
 * token. Chatwoot refuses a `setUser` whose hash does not match, so nobody can open a conversation
 * as someone else by typing their id into the browser console.
 */
export function chatwootIdentifierHash(identifier: string, hmacToken: string): string {
  return createHmac("sha256", hmacToken).update(identifier).digest("hex");
}

/**
 * Where the widget loads from, or `null` when the support chat is off: no website token (dev,
 * previews, tests, a self-hosted build) means no widget and no call to Chatwoot at all.
 *
 * Only the environment. The root layout calls this on every page, and who the visitor is costs
 * three queries, so the widget asks for that itself (`getChatwootUser`), once the visitor has
 * accepted the banner and the SDK is loading.
 */
export function getChatwootConfig(): ChatwootConfig | null {
  const websiteToken = process.env.NEXT_PUBLIC_CHATWOOT_WEBSITE_TOKEN;
  const baseUrl = process.env.NEXT_PUBLIC_CHATWOOT_BASE_URL?.replace(/\/+$/, "");
  if (!websiteToken || !baseUrl) return null;
  return { baseUrl, websiteToken };
}

/** The signed-in visitor as Chatwoot should see them, or `null` when signed out or the chat is off. */
export async function getChatwootUser(): Promise<ChatwootUser | null> {
  if (!getChatwootConfig()) return null;
  const session = await getSessionIfExists();
  if (!session) return null;

  const [org, plan, agents] = await Promise.all([
    db.query.organization.findFirst({ where: eq(organization.id, session.organizationId), columns: { name: true } }),
    resolvePlanForOrg(session.organizationId),
    agentCountFor(session.organizationId),
  ]);

  const hmacToken = process.env.CHATWOOT_HMAC_TOKEN;
  return {
    identifier: session.userId,
    name: session.user?.name || session.user?.email || "",
    email: session.user?.email ?? "",
    identifierHash: hmacToken ? chatwootIdentifierHash(session.userId, hmacToken) : undefined,
    attributes: {
      org_id: session.organizationId,
      org_name: org?.name ?? "",
      plan: plan ?? "none",
      agents,
      role: session.memberRole,
    },
  };
}
