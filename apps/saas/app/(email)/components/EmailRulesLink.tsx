import Link from "next/link";
import { cn } from "@/lib/utils";

/** The Email rules on Security rules, filtered to them; `#email` is the Email group of the list (or its line on adding a mailbox). */
export const EMAIL_RULES_HREF = "/dashboard/security?type=email#email";

import { linkClass } from "@controlclaw/console-ui/lib/link-class";

export { linkClass };

/** One line pointing a mailbox page (AgentMail, Google) at the email rules that cover it. */
export function EmailRulesLink({ className }: { className?: string }) {
  return (
    <p className={cn("text-xs text-ink-2", className)} data-testid="email-rules-link">
      Who can email your agents, and whom they can email:{" "}
      <Link href={EMAIL_RULES_HREF} className={linkClass}>
        Email rules
      </Link>
    </p>
  );
}
