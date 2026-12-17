import type { UnconfirmedAccountReport } from "@/lib/auth.unconfirmed-account.shared";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The lines "Continuing removes" lists, in plain words. Empty when the account has nothing to remove. */
export function waysInLines(r: UnconfirmedAccountReport, after: "link" | "reset" = "link"): string[] {
  const lines: string[] = [];
  if (r.password) lines.push(after === "reset" ? "Its old password" : "Its password");
  if (r.linkedSignIns) lines.push(plural(r.linkedSignIns, "Google or GitHub sign-in", "Google or GitHub sign-ins"));
  if (r.passkeys) lines.push(plural(r.passkeys, "passkey", "passkeys"));
  if (r.twoFactor) lines.push("Two-step sign-in and its backup codes");
  if (r.apiKeys) lines.push(plural(r.apiKeys, "API key", "API keys"));
  if (r.connectedApps) lines.push(plural(r.connectedApps, "connected app (MCP)", "connected apps (MCP)"));
  if (r.sessions) lines.push(`Signed in on ${plural(r.sessions, "device", "devices")}: all signed out`);
  if (r.invitationsSent.length) {
    const who = r.invitationsSent.slice(0, 5).map((i) => `${i.email} (${i.organizationName})`).join(", ");
    const more = r.invitationsSent.length > 5 ? `, and ${r.invitationsSent.length - 5} more` : "";
    lines.push(`${plural(r.invitationsSent.length, "pending invitation", "pending invitations")} it sent, cancelled: ${who}${more}`);
  }
  return lines;
}

/**
 * What proving an unconfirmed address removes, what stays, and how to set things again. Shown on
 * `/login/confirm-address` and `/login/reset-password` before anything is removed.
 */
/** "2 agents, 1 model key and 3 channels": what the account's organizations hold. Empty when nothing. */
export function setUpWords(r: UnconfirmedAccountReport): string {
  const { agents, modelKeys, channels, sshKeys, integrations } = r.setUp;
  const parts = [
    agents ? plural(agents, "agent", "agents") : null,
    modelKeys ? plural(modelKeys, "model key", "model keys") : null,
    channels ? plural(channels, "channel", "channels") : null,
    sshKeys ? plural(sshKeys, "SSH key", "SSH keys") : null,
    integrations ? plural(integrations, "connected app", "connected apps") : null,
  ].filter((p): p is string => !!p);
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

export function WaysInList({ report, after }: { report: UnconfirmedAccountReport; after: "link" | "reset" }) {
  const lines = waysInLines(report, after);
  const shared = report.organizations.filter((o) => o.otherMembers > 0);
  const setUp = setUpWords(report);
  const one = Object.values(report.setUp).reduce((a, b) => a + b, 0) === 1;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }} data-testid="ways-in">
      {lines.length ? (
        <div>
          <p className="ob-section-label">{after === "reset" ? "Setting a new password also removes" : "Continuing removes"}</p>
          <ul className="ob-list" data-testid="ways-in-removed">
            {lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="ob-fine">Nothing else can sign in to this account.</p>
      )}
      <div>
        <p className="ob-section-label">What stays</p>
        <ul className="ob-list">
          <li>Your organizations, agents, billing and data.</li>
          {shared.length ? (
            <li data-testid="ways-in-shared">
              Check who else is in{" "}
              {shared
                .slice(0, 5)
                .map((o) => `${o.name} (${plural(o.otherMembers, "other person", "other people")})`)
                .join(", ")}
              . Someone else may have invited them.
            </li>
          ) : null}
          {setUp ? (
            <li data-testid="ways-in-set-up">
              Your organizations hold {setUp}. Someone else may have set {one ? "it" : "them"} up: check {one ? "it" : "them"}, or
              delete {one ? "it" : "them"}, before you use {one ? "it" : "them"}. An agent page opened elsewhere stays open for up
              to 12 hours.
            </li>
          ) : null}
        </ul>
      </div>
      {lines.length ? (
        <p className="ob-fine">
          {after === "reset"
            ? "You can add a passkey and two-step sign-in again in Settings, Security."
            : "You can set a password, a passkey and two-step sign-in again in Settings, Security."}
        </p>
      ) : null}
    </div>
  );
}
