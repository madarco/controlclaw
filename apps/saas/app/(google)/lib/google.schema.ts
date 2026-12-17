import { z } from "zod";

/**
 * The organization's own Google account (docs/plans/google-account.md), shared between the client
 * and the server. No server-only import here — a client component imports this file.
 */

/** The Google page's intro, also shown on the demo page. */
export const GOOGLE_PAGE_INTRO =
  "Let your agents use Google mail, calendar and files. You can give them limited access to your personal account. Or create a dedicated account and share your calendar and Drive files with it, read-only or read-write. Agents use Google sign-in (OAuth), not passwords, and your firewall keeps every secret, not the agents.";

/** The services an organization can grant. The order is the order the console lists them in. */
export const GOOGLE_SERVICES = ["gmail", "calendar", "drive", "contacts", "sheets", "docs"] as const;
export const googleServiceSchema = z.enum(GOOGLE_SERVICES);
export type GoogleServiceId = (typeof GOOGLE_SERVICES)[number];

/** What each service is called, what it needs enabling, and what `gog` does with it. */
export const GOOGLE_SERVICE_CATALOG: Array<{ id: GoogleServiceId; name: string; api: string; blurb: string }> = [
  { id: "gmail", name: "Gmail", api: "Gmail API", blurb: "Search, read, label and send mail." },
  { id: "calendar", name: "Calendar", api: "Google Calendar API", blurb: "Read and change events." },
  { id: "drive", name: "Drive", api: "Google Drive API", blurb: "List, read and write files." },
  { id: "contacts", name: "Contacts", api: "People API", blurb: "Look people up." },
  { id: "sheets", name: "Sheets", api: "Google Sheets API", blurb: "Read and write spreadsheets." },
  { id: "docs", name: "Docs", api: "Google Docs API", blurb: "Read and write documents." },
];

export function googleServiceName(id: GoogleServiceId): string {
  return GOOGLE_SERVICE_CATALOG.find((s) => s.id === id)?.name ?? id;
}

export const gmailScopeSchema = z.enum(["full", "readonly", "send", "read-send"]);
export const driveScopeSchema = z.enum(["full", "readonly", "file"]);
export const googleAudienceSchema = z.enum(["internal", "external_production", "external_testing"]);

export type GmailScopeId = z.infer<typeof gmailScopeSchema>;
export type DriveScopeId = z.infer<typeof driveScopeSchema>;
export type GoogleAudienceId = z.infer<typeof googleAudienceSchema>;

/** What each Gmail choice actually lets an agent do, in the words the dialog uses. */
export const GMAIL_SCOPE_CHOICES: Array<{ id: GmailScopeId; name: string; blurb: string }> = [
  { id: "readonly", name: "Read only", blurb: "Search and read mail. Cannot send or change anything." },
  { id: "read-send", name: "Read and send", blurb: "Search, read and send. Cannot delete or change labels." },
  { id: "full", name: "Full", blurb: "Read, send, label, archive, delete, and change settings." },
  { id: "send", name: "Send only", blurb: "Send mail and nothing else." },
];

export const DRIVE_SCOPE_CHOICES: Array<{ id: DriveScopeId; name: string; blurb: string }> = [
  { id: "readonly", name: "Read only", blurb: "Read every file the account can see." },
  { id: "file", name: "Only its own files", blurb: "Read and write only files the agents created." },
  { id: "full", name: "Full", blurb: "Read and write every file the account can see." },
];

/**
 * How the customer published their OAuth app. It decides whether the connection expires: an External
 * app still in Testing has its refresh token killed by Google after seven days.
 */
export const GOOGLE_AUDIENCE_CHOICES: Array<{ id: GoogleAudienceId; name: string; blurb: string; expires: boolean }> = [
  { id: "internal", name: "Internal (Workspace)", blurb: "Nothing expires and there is no warning screen.", expires: false },
  { id: "external_production", name: "External, published", blurb: "Nothing expires. Google shows an unverified-app warning once.", expires: false },
  {
    id: "external_testing",
    name: "External, in Testing",
    blurb: "Google ends the connection after 7 days and you have to reconnect. Publish the app to stop that.",
    expires: true,
  },
];

export function audienceExpires(audience: GoogleAudienceId): boolean {
  return GOOGLE_AUDIENCE_CHOICES.find((a) => a.id === audience)?.expires ?? false;
}

/**
 * A Google OAuth client id. `<digits>-<random>.apps.googleusercontent.com`, or the bare
 * `<digits>.apps.googleusercontent.com` older projects hand out. Checked here so a typo fails next
 * to the field rather than as a refusal from Google two screens later.
 *
 * The leading digits are the project **number**, not the project id, which is why the project is a
 * field of its own rather than something read out of this.
 */
export const googleClientIdSchema = z
  .string()
  .trim()
  .min(1, "Paste the client ID from your OAuth client.")
  .regex(/^[0-9]+(-[A-Za-z0-9_]+)?\.apps\.googleusercontent\.com$/, "A client ID ends in .apps.googleusercontent.com. Copy it from the OAuth client you created.");

export const googleClientSecretSchema = z
  .string()
  .trim()
  .min(1, "Paste the client secret.")
  .max(512, "That’s too long for a client secret. Check that you pasted only the secret.");

/** Google's own rule: 6–30 characters, lowercase letters, digits and hyphens, not ending in one. */
export const googleProjectIdSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, "A project ID is lowercase letters, digits and hyphens, like acme-agents.");

/** What a `client_secret_*.json` holds that the setup page needs. */
export type OauthClientFile = { clientId: string; clientSecret: string; projectId: string; redirectUris: string[] };

/**
 * The fields out of Google's own `client_secret_*.json`, or a sentence saying what is wrong with it.
 *
 * Read in the browser and used to fill the fields below it; the file itself is not uploaded and not
 * stored. The secret goes exactly where a typed one goes — into `google.connect`, and on to the
 * firewall.
 *
 * Two of the checks are worth more than the parsing. A Desktop-app client (`installed` rather than
 * `web`) cannot do this flow at all, and a service account key is the *other* Google credential this
 * product takes — both are easy to download by mistake, and both otherwise fail several screens later
 * in Google's words rather than here in ours.
 */
/** What the client-file drop says about a service account key: it is the Drive folders file. */
export const SERVICE_ACCOUNT_FILE_MESSAGE =
  "That is a service account key, not an OAuth client. A service account has no mailbox and no calendar. It is the file Drive folders use.";

export function parseOauthClientJson(raw: string): OauthClientFile | string {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return "That isn’t the OAuth client file. Download it from the Cloud console under APIs & Services → Credentials.";
  }
  // `JSON.parse("null")` succeeds and is not caught above, so this is not redundant: reading a key
  // off it throws, and the caller is a drag-and-drop handler with nowhere to put an exception.
  if (!json || typeof json !== "object") return "That JSON isn’t an OAuth client file.";
  const block = (json.web ?? json.installed) as Record<string, unknown> | undefined;
  if (!block || typeof block !== "object") {
    return json.type === "service_account" ? SERVICE_ACCOUNT_FILE_MESSAGE : "That JSON isn’t an OAuth client file.";
  }
  if (!json.web) return "That is a Desktop app client. Create one of type Web application instead: this sign-in needs a registered redirect URI.";

  const clientId = typeof block.client_id === "string" ? block.client_id.trim() : "";
  const clientSecret = typeof block.client_secret === "string" ? block.client_secret.trim() : "";
  const projectId = typeof block.project_id === "string" ? block.project_id.trim() : "";
  const tokenUri = typeof block.token_uri === "string" && block.token_uri ? block.token_uri : "https://oauth2.googleapis.com/token";
  if (!googleClientIdSchema.safeParse(clientId).success) return "That file has no usable client_id.";
  if (!clientSecret) return "That file has no client_secret. Download it again from the OAuth client itself: that copy includes the secret.";
  if (!/^https:\/\/oauth2\.googleapis\.com\/token$/.test(tokenUri)) return "That file’s token_uri isn’t Google’s. Download the client JSON again from the Cloud console.";

  const redirectUris = Array.isArray(block.redirect_uris) ? block.redirect_uris.filter((u): u is string => typeof u === "string") : [];
  // Dropped rather than filled in when it is not a project id: the field is optional, and a value
  // the connect form would refuse is worse than an empty one.
  return { clientId, clientSecret, projectId: googleProjectIdSchema.safeParse(projectId).success ? projectId : "", redirectUris };
}

/**
 * Whether this console's callback is missing from the client's registered list — the mistake that
 * otherwise surfaces as Google's `redirect_uri_mismatch` after the person has already left the page.
 */
export function redirectUriMissing(file: OauthClientFile, redirectUri: string): boolean {
  return !file.redirectUris.includes(redirectUri);
}

export type GoogleTone = "allow" | "ask" | "block" | "muted";

/**
 * The one line that says where the account stands. Shared, because the Integrations card and the
 * setup page have to agree about it — a summary that disagrees with the page it links to is worse
 * than no summary.
 */
export function googleStatusLine(view: GoogleView): { text: string; tone: GoogleTone } {
  const account = view.account;
  if (!account) return { text: "No Google account connected", tone: "muted" };
  if (account.state === "pending") return { text: "Waiting for the firewall to apply it", tone: "ask" };
  if (account.state === "failed") return { text: account.lastError ?? "Google refused the connection", tone: "block" };
  return { text: `${view.agents.filter((a) => a.granted).length} of ${view.agents.length} agents can use it`, tone: "allow" };
}

/**
 * What a service row shows: whether the account covers it, and what it would take to change that.
 *
 * Widening is a reconnect and narrowing is not — Google bakes the permissions into the consent, so
 * `runSetGoogleServices` refuses anything added. The row says that before the click rather than
 * letting someone toggle a switch and read a refusal.
 */
export function googleServiceRow(account: GoogleAccountView | null, id: GoogleServiceId): { on: boolean; needs: string | null } {
  if (!account || account.state === "removed") return { on: false, needs: "Connect a Google account first." };
  if (account.services.includes(id)) return { on: true, needs: null };
  return { on: false, needs: "Reconnect with this ticked. Google sets the permissions at sign-in, so you can’t add one later without reconnecting." };
}

export const connectGoogleInputSchema = z.object({
  clientId: googleClientIdSchema,
  clientSecret: googleClientSecretSchema,
  /**
   * Optional. Sent as `X-Goog-User-Project` on every call the agents make. With a user OAuth token
   * Google already attributes quota to the client's own project, so this is only needed when an API
   * asks for it — and a project the account may not use turns working calls into a refusal, which is
   * why it is not filled in by default.
   */
  projectId: googleProjectIdSchema.optional().or(z.literal("")),
  services: z.array(googleServiceSchema).min(1, "Pick at least one service.").max(GOOGLE_SERVICES.length),
  gmailScope: gmailScopeSchema.default("read-send"),
  driveScope: driveScopeSchema.default("readonly"),
  audience: googleAudienceSchema,
  /** Which agents get the account straight away. The rest can be given it afterwards. */
  vmIds: z.array(z.string()).max(50).default([]),
});

export const grantGoogleInputSchema = z.object({
  vmId: z.string(),
  granted: z.boolean(),
});

export const setGoogleServicesInputSchema = z.object({
  services: z.array(googleServiceSchema).min(1, "Pick at least one service.").max(GOOGLE_SERVICES.length),
});

export const confirmGoogleChangeInputSchema = z.object({
  changeId: z.string(),
  code: z.string().trim().min(1).max(16),
});

export const googleChangeIdInputSchema = z.object({ changeId: z.string() });

/** Which agent to push again (T-64). No code: see `runRepushGoogleAgent`. */
export const repushGoogleAgentInputSchema = z.object({ vmId: z.string() });

export type ConnectGoogleInput = z.infer<typeof connectGoogleInputSchema>;
export type GrantGoogleInput = z.infer<typeof grantGoogleInputSchema>;
export type SetGoogleServicesInput = z.infer<typeof setGoogleServicesInputSchema>;

/** A change queued for longer than this reads as stuck, and the console offers a cancel. */
export const GOOGLE_CHANGE_STUCK_MS = 60_000;

/**
 * What the console shows when a box would not answer `GET /google/status`.
 *
 * Two different answers with two different fixes, and the console's advice has to differ: a box whose
 * Ansible predates `gog` answers **501** and needs its Update button, while anything else is a box
 * that did not answer. `callVmAgent` throws `Agent error <status>: <body>` for any non-2xx, so the
 * status is what tells them apart — an earlier version replaced both with "did not answer", which
 * contradicted the feature doc's promise that the console says the agent needs updating.
 *
 * The body is deliberately not passed on: whatever a box or a proxy in front of it said is not text to
 * put in front of a customer. It is in the server log.
 */
export function agentStatusError(error: Error): string {
  return /Agent error 501\b/.test(error.message)
    ? "This agent doesn’t have the Google tool (gog) yet. Update it from its Settings page."
    : "This agent didn’t answer. Check that it’s running.";
}

// ---- views ----

export type GoogleAgentView = {
  vmId: string;
  name: string;
  displayName: string | null;
  status: string;
  granted: boolean;
  /** `gog --version` as the box last reported it. Null on a box that has no `gog` yet. */
  gogVersion: string | null;
  /** Whether the box is actually holding a placeholder, as it last reported. */
  hasPlaceholder: boolean;
  lastError: string | null;
  reportedAt: string | null;
  /** A `google.push` for this agent is queued on the firewall right now. */
  pushing: boolean;
};

/**
 * Whether this agent was granted the account and has not got it (T-64), which is what the Retry
 * button on the setup page is for.
 *
 * Two ways a granted box ends up without a placeholder and never gets one on its own: it was
 * rebuilt or rebooted after the grant (`queueGooglePush` only fires on an agent's first `/ready`),
 * or its push failed once. Both leave a row saying granted while the box holds nothing.
 *
 * `reportedAt` is what makes the check honest: a box that has never reported has
 * `hasPlaceholder: false` because nobody asked it, not because it answered no, and offering Retry
 * there would put a button next to every agent the moment the account is connected.
 */
export function googleAgentNeedsPush(agent: GoogleAgentView): boolean {
  if (!agent.granted) return false;
  return !!agent.lastError || (!!agent.reportedAt && !agent.hasPlaceholder);
}

export type GoogleAccountView = {
  id: string;
  accountLabel: string | null;
  services: GoogleServiceId[];
  scopes: string[];
  gmailScope: GmailScopeId;
  driveScope: DriveScopeId;
  audience: GoogleAudienceId;
  clientId: string | null;
  projectId: string | null;
  state: "pending" | "active" | "failed" | "removed";
  lastError: string | null;
  updatedAt: string;
};

/**
 * What a connect or reconnect asked for: everything the form sent except the secret, which never
 * comes back from the server. The page shows it while the sign-in is open and fills the form with it
 * after a failed attempt, so fixing one service does not mean ticking everything again.
 */
export type GoogleConnectRequest = {
  clientId: string | null;
  projectId: string | null;
  services: GoogleServiceId[];
  gmailScope: GmailScopeId;
  driveScope: DriveScopeId;
  audience: GoogleAudienceId;
};

/** Shaped for `useFirewallChange`, which channels, model providers and integrations share. */
export type GoogleChangeView = {
  id: string;
  kind: string;
  summary: string;
  status: "queued" | "awaiting_authorization" | "awaiting_code" | "applied" | "failed" | "expired" | "cancelled";
  /** Where the person has to go to consent. Set while the status is `awaiting_authorization`. */
  authorizeUrl: string | null;
  sentVia: string | null;
  attemptsLeft: number | null;
  expiresAt: string | null;
  error: string | null;
  tofu: boolean;
  createdAt: string;
  stuck: boolean;
  /** Set on a connect or reconnect; null on every other kind. */
  request: GoogleConnectRequest | null;
};

export type GoogleView = {
  /** Null when the organization has not connected a Google account. */
  account: GoogleAccountView | null;
  agents: GoogleAgentView[];
  /** False when this organization has no firewall, which is where the whole feature lives. */
  firewallReady: boolean;
  /** False when the firewall's software predates the `google.*` commands. */
  firewallSupportsGoogle: boolean;
  openChange: GoogleChangeView | null;
  recent: GoogleChangeView[];
  canManage: boolean;
  /** What the console tells people to register as the redirect URI in their own OAuth client. */
  redirectUri: string;
};
