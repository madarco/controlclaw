import { Bot, ClipboardList, FlaskConical, Globe, Mail, MessageSquare, Send, Terminal, UserRound } from "lucide-react";
import { CREATE_TEMPLATE_IDS, DEV_TEMPLATE_IDS, TEMPLATE_NAMES, devTemplatesAllowed, type TemplateId } from "@/app/(templates)/lib/system-templates";

/**
 * Shared agent vocabulary — the starter templates, the inbound channels and the slug helpers used by
 * BOTH the console's create-agent modal and onboarding step 2. Client-safe (no server imports) so it
 * can be pulled into either.
 */

const TEMPLATE_ICONS: Record<TemplateId, typeof Bot> = {
  "personal-assistant": UserRound,
  "software-factory": Terminal,
  "chief-of-staff": ClipboardList,
  support: MessageSquare,
  blank: Bot,
  example: FlaskConical,
  "example-failing": FlaskConical,
};

const entry = (id: TemplateId) => ({ id, Icon: TEMPLATE_ICONS[id], name: TEMPLATE_NAMES[id]?.name ?? id, sub: TEMPLATE_NAMES[id]?.sub ?? "" });

/**
 * The templates offered when an agent is created, in the owner's order (docs/plans/agent-templates.md).
 * Outside production the two example templates are offered too, for testing on a dev pair.
 */
export const AGENT_TEMPLATES = [...CREATE_TEMPLATE_IDS.map(entry), ...(devTemplatesAllowed() ? DEV_TEMPLATE_IDS.map(entry) : [])];

export const AGENT_CHANNELS = [
  { id: "web", Icon: Globe, name: "Web embed" },
  { id: "telegram", Icon: Send, name: "Telegram" },
  { id: "whatsapp", Icon: MessageSquare, name: "WhatsApp" },
  { id: "slack", Icon: MessageSquare, name: "Slack" },
  { id: "email", Icon: Mail, name: "Email" },
  { id: "api", Icon: Terminal, name: "REST API" },
] as const;

/** Turn a display name into a URL/hostname-ish slug. May still start with a digit or be empty. */
export const autoSlug = (v: string) =>
  v
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);

/**
 * Coerce a name/slug into a valid Hetzner hostname (must start with a letter or digit, max 63).
 * Falls back to an `agent-` prefix when the slug would otherwise be empty or start with a dash.
 */
export function toHostname(input: string): string {
  const slug = autoSlug(input);
  if (slug && /^[a-z0-9]/.test(slug)) return slug;
  return `agent-${slug}`.replace(/-+$/g, "").slice(0, 63) || "agent";
}
