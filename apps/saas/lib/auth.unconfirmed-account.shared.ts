/**
 * What proving an unconfirmed address removes (`lib/auth.unconfirmed-account.ts`). Types only, for
 * the pages that show it.
 */

/** Counts of each way into an account. */
export type WaysIn = {
  password: boolean;
  /** Google, GitHub and other linked sign-ins. */
  linkedSignIns: number;
  passkeys: number;
  twoFactor: boolean;
  apiKeys: number;
  /** MCP clients connected to the account (consents). */
  connectedApps: number;
  sessions: number;
};

/** An unconfirmed account before the proof: what goes, and what stays for its owner to check. */
export type UnconfirmedAccountReport = WaysIn & {
  email: string;
  /** Pending invitations the account sent. They are cancelled. */
  invitationsSent: { email: string; organizationName: string }[];
  /** Organizations the account is in, with how many other people are in each. They all stay. */
  organizations: { name: string; otherMembers: number }[];
  /** What those organizations hold that someone else may have set up. It all stays. */
  setUp: { agents: number; modelKeys: number; channels: number; sshKeys: number; integrations: number };
};
