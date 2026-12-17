"use client";

import type { ComponentProps } from "react";
import { FirewallNotice as SharedFirewallNotice } from "@controlclaw/console-ui/firewall/integrations";

export { AuthorizeNote, ChangeHistory, PendingNote, statusLine, type Tone } from "@controlclaw/console-ui/firewall/integrations";

/** The shared notice, linking to the console's Firewall page. */
export function FirewallNotice(props: Omit<ComponentProps<typeof SharedFirewallNotice>, "firewallHref">) {
  return <SharedFirewallNotice firewallHref="/dashboard/firewall" {...props} />;
}
