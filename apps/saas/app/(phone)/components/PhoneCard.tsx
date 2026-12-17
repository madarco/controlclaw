import { OfficialCard } from "@/app/(integrations)/components/OfficialCard";
import { phoneStatusLine } from "../lib/phone.schema";
import type { getPhone } from "../lib/phone.server";

type PhoneView = Pick<Awaited<ReturnType<typeof getPhone>>, "summary" | "needsToken" | "agents">;

/** An account exists, in whatever state: the card offers Manage rather than Set up. */
export function phoneSetUp(phone: Pick<PhoneView, "summary" | "needsToken">): boolean {
  return !!phone.summary.accountSid || phone.needsToken;
}

/** Set up and working: the card's Connected pill and the page's "N of 4 connected". */
export function phoneConnected(phone: PhoneView): boolean {
  return phoneSetUp(phone) && phoneStatusLine(phone).tone === "allow";
}

/**
 * The Phone card on the Integrations page. Like the Google and Drive cards it owns nothing: it says
 * where Phone stands and opens `/dashboard/integrations/phone`.
 */
export function PhoneCard({ phone }: { phone: PhoneView }) {
  const set = phoneSetUp(phone);
  const vmId = phone.summary.assignment?.vmId;
  const agent = vmId ? phone.agents.find((a) => a.id === vmId) : undefined;

  return (
    <OfficialCard
      href="/dashboard/integrations/phone"
      data-testid="phone-card"
      name="Phone"
      tag="Your Twilio number"
      mark="☎"
      color="#f22f46"
      setUp={set}
      connected={phoneConnected(phone)}
      // Asked for the token again: none is stored, so nothing is held for the agents.
      held={!!phone.summary.accountSid && !phone.needsToken}
      can={["Call your agent", "It calls for you", "Call history"]}
      status={phoneStatusLine(phone)}
      hint="Bring a Twilio number. Twilio bills your account for calls."
      agents={agent ? [{ id: agent.id, name: agent.name }] : []}
    />
  );
}
