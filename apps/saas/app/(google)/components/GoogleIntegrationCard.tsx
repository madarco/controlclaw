import { OfficialCard } from "@/app/(integrations)/components/OfficialCard";
import { audienceExpires, googleServiceName, googleStatusLine, type GoogleAccountView, type GoogleView } from "../lib/google.schema";

const DEFAULT_CAN = ["Read and send email", "Manage calendar", "Look up contacts"];

/** What the connected account lets agents do, from the services and Gmail access it was granted. */
function canDo(account: GoogleAccountView): string[] {
  const gmail = { full: "Read and send email", "read-send": "Read and send email", readonly: "Read email", send: "Send email" }[account.gmailScope];
  const by: Record<string, string> = { gmail, calendar: "Manage calendar", contacts: "Look up contacts", drive: "Open Drive files", sheets: "Work in Sheets", docs: "Work in Docs" };
  return account.services.map((s) => by[s]).filter((x): x is string => !!x).slice(0, 4);
}

/** An account exists, in whatever state: the card offers Manage rather than Set up. */
export function googleSetUp(google: Pick<GoogleView, "account">): boolean {
  return !!google.account;
}

/** Set up and working: the card's Connected pill and the page's "N of 4 connected". */
export function googleConnected(google: GoogleView): boolean {
  return googleSetUp(google) && googleStatusLine(google).tone === "allow";
}

/**
 * The Google card on the Integrations page. It owns nothing: it says where the account stands and
 * opens the setup page, where every control lives.
 *
 * A summary that can disagree with the page it links to would be worse than no summary, so the
 * status line is the same function the page uses.
 */
export function GoogleIntegrationCard({ google }: { google: GoogleView }) {
  const account = google.account;
  const covers = (account?.services ?? []).map((s) => googleServiceName(s));

  return (
    <OfficialCard
      href="/dashboard/integrations/google"
      data-testid="google-card"
      name="Google Workspace"
      tag="One Google account for your agents"
      mark="G"
      color="#1a73e8"
      setUp={googleSetUp(google)}
      connected={googleConnected(google)}
      can={account ? canDo(account) : DEFAULT_CAN}
      status={googleStatusLine(google)}
      account={account?.accountLabel}
      accountTestId="google-card-label"
      details={
        covers.length ? (
          <span className="min-w-0 truncate text-ink-2" data-testid="google-card-covers">
            {covers.join(" · ")}
          </span>
        ) : null
      }
      warn={
        account && audienceExpires(account.audience) ? (
          <span data-testid="google-card-expiry">Your OAuth app is still in Testing, so Google ends this connection after seven days.</span>
        ) : null
      }
      hint="Sign in with your own Google OAuth app. Every secret stays on your firewall."
      agents={google.agents.filter((a) => a.granted).map((a) => ({ id: a.vmId, name: a.displayName || a.name }))}
    />
  );
}
