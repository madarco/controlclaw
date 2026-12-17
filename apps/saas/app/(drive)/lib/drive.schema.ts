import { z } from "zod";

/**
 * Google Drive folders (docs/plans/drive-folders.md), shared between the client and the server.
 * No server-only import here — a client component imports this file.
 */

/**
 * A folder name becomes a directory under `/home/controlclaw/drive/` on every agent that
 * mounts it. The same rule holds on the firewall (`isValidFolderName`) and in `cc-drive-apply`;
 * this is the first of the three and the only one a person sees the message from.
 */
export const driveFolderNameSchema = z
  .string()
  .trim()
  .min(1, "Give the folder a name.")
  .max(40, "Keep the name to 40 characters.")
  .regex(/^[A-Za-z0-9][A-Za-z0-9 _-]*$/, "Use letters, numbers, spaces, hyphens and underscores, starting with a letter or number.");

export const driveFolderModeSchema = z.enum(["ro", "rw"]);

/**
 * What someone pastes: the URL of a folder in Drive, or the id on its own. Google's folder URLs
 * are `https://drive.google.com/drive/folders/<id>` with anything after it, and `?resourcekey=` on
 * a shared one. Asking for the id alone would mean explaining where to find it.
 */
export const driveFolderRefSchema = z
  .string()
  .trim()
  .min(1, "Paste the link to the folder in Google Drive.")
  .max(2048)
  .refine((v) => extractFolderId(v) !== null, "That isn’t a Google Drive folder link. Use Copy link in the folder’s Share dialog, or copy Drive’s address bar.");

const FOLDER_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;

/** The folder id out of whatever was pasted, or null. Exported so the dialog can echo it back. */
export function extractFolderId(input: string): string | null {
  const value = input.trim();
  if (FOLDER_ID_RE.test(value)) return value;
  const match = /\/folders\/([A-Za-z0-9_-]{10,200})/.exec(value);
  if (match) return match[1];
  // `?id=` is the older Drive link shape, still handed out by some share dialogs.
  try {
    const id = new URL(value).searchParams.get("id");
    if (id && FOLDER_ID_RE.test(id)) return id;
  } catch {
    // Not a URL; nothing more to try.
  }
  return null;
}

/**
 * A Google service-account key, as downloaded from the Cloud console. Parsed here so a wrong file
 * fails with a sentence rather than as a refusal from Google a minute later — and only ever in
 * memory: what is stored is nothing, and what is sent is the encrypted half of one firewall
 * command.
 */
export const serviceAccountKeySchema = z
  .string()
  .trim()
  .min(1, "Paste the service account key.")
  .max(16_384, "That is larger than a service account key.")
  .superRefine((raw, ctx) => {
    const parsed = parseServiceAccountKey(raw);
    if (typeof parsed === "string") ctx.addIssue({ code: "custom", message: parsed });
  });

export type ServiceAccountKey = { clientEmail: string; privateKey: string; tokenUri: string };

/**
 * Any Google service account: `…@<project>.iam.gserviceaccount.com` for one you create, and
 * `…@developer.gserviceaccount.com` / `…@appspot.gserviceaccount.com` for the Compute Engine and App
 * Engine defaults, which have downloadable keys too.
 */
const SERVICE_ACCOUNT_EMAIL_RE = /^[^@\s]+@([^@\s]+\.)?gserviceaccount\.com$/;

/**
 * What the key step says when somebody gives it the OAuth client file (`client_secret_*.json`).
 * That file belongs to the Google account integration, and it is the likeliest wrong file: both are
 * JSON from the same Cloud console. Exported so the key step can link to that integration after it.
 */
export const OAUTH_CLIENT_FILE_MESSAGE =
  "That is an OAuth client file (client_secret_….json). It is for the Google account integration, not for Drive folders. Drive folders need a service account key.";

/** The three fields the firewall needs, or a sentence saying what is wrong with the file. */
export function parseServiceAccountKey(raw: string): ServiceAccountKey | string {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return "That isn’t the JSON key file. Download it from the Cloud console under IAM & Admin → Service Accounts → Keys.";
  }
  // `JSON.parse("null")` and `JSON.parse("3")` succeed, and reading a key off either throws. The file
  // drop that calls this has nowhere to put an exception.
  if (!json || typeof json !== "object" || Array.isArray(json)) return "That JSON is not a service account key.";
  if (json.web || json.installed) return OAUTH_CLIENT_FILE_MESSAGE;
  if (json.type !== "service_account") {
    return json.type === "authorized_user"
      ? "That is a gcloud user credential, not a service account key. Create a service account and download its key."
      : "That JSON is not a service account key.";
  }
  const clientEmail = typeof json.client_email === "string" ? json.client_email : "";
  const privateKey = typeof json.private_key === "string" ? json.private_key : "";
  const tokenUri = typeof json.token_uri === "string" && json.token_uri ? json.token_uri : "https://oauth2.googleapis.com/token";
  if (!clientEmail) return "That key has no client_email.";
  // The address the folders are shared with. Every service account is under gserviceaccount.com, so
  // anything else is not the file the Keys tab downloads.
  if (!SERVICE_ACCOUNT_EMAIL_RE.test(clientEmail)) {
    return `That key’s client_email (${clientEmail.slice(0, 120)}) is not a service account address. It should end in .gserviceaccount.com.`;
  }
  if (!privateKey.includes("PRIVATE KEY")) return "That key has no private_key.";
  // The exchange is a POST to Google with a signed assertion; anything else is not that.
  if (!/^https:\/\/oauth2\.googleapis\.com\/token$/.test(tokenUri)) return "That key’s token_uri isn’t Google’s.";
  return { clientEmail, privateKey, tokenUri };
}

/** The scopes a connection can be granted. Read-write is only asked for when a folder needs it. */
export const DRIVE_SCOPE_RW = "https://www.googleapis.com/auth/drive";
export const DRIVE_SCOPE_RO = "https://www.googleapis.com/auth/drive.readonly";

/**
 * Which credential a connection uses. Two, and they are genuinely different things (T-78):
 *
 * - `google_account` borrows the org Google account the firewall already holds. It is the
 *   recommended one because it is the only one that can **write** to an ordinary My Drive folder —
 *   a service account owns no storage, so Drive refuses every write there — and because it needs no
 *   Cloud console trip. What it costs is reach: the mount gets whatever that account's Drive scope
 *   allows, which is why the console says to give the agents a Google account of their own.
 * - `service_account` is the narrower one, kept as the advanced route: the identity owns nothing and
 *   sees only the folders shared with its address, and read-write needs a shared drive or
 *   domain-wide delegation.
 *
 * A discriminated union rather than optional fields, so a `google_account` payload cannot smuggle a
 * key and a `service_account` one cannot arrive without it.
 */
export const connectDriveInputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("service_account"),
    key: serviceAccountKeySchema,
    /** Only for Workspace domain-wide delegation; almost nobody needs it. */
    subject: z.string().trim().email("That isn’t an email address.").optional().or(z.literal("")),
    /** Ask for write access now, so a read-write folder does not need a second setup later. */
    allowWrites: z.boolean().default(false),
  }),
  z.object({
    kind: z.literal("google_account"),
    /**
     * Whether to use the account's write access. Only offerable when Google granted the full Drive
     * scope; the server checks that rather than trusting this, because the answer lives on the
     * firewall's copy of what consent returned.
     */
    allowWrites: z.boolean().default(false),
  }),
]);

export const addDriveFolderInputSchema = z.object({
  folder: driveFolderRefSchema,
  name: driveFolderNameSchema,
  mode: driveFolderModeSchema.default("ro"),
  vmIds: z.array(z.string()).max(50).default([]),
});

export const editDriveFolderInputSchema = z.object({
  folderRowId: z.string(),
  name: driveFolderNameSchema,
  mode: driveFolderModeSchema,
});

export const driveFolderIdInputSchema = z.object({ folderRowId: z.string() });

export const assignDriveFolderInputSchema = z.object({
  folderRowId: z.string(),
  vmId: z.string(),
  attached: z.boolean(),
});

export const confirmDriveChangeInputSchema = z.object({
  changeId: z.string(),
  code: z.string().trim().min(1).max(16),
});

export const driveChangeIdInputSchema = z.object({ changeId: z.string() });

export type ConnectDriveInput = z.infer<typeof connectDriveInputSchema>;
export type AddDriveFolderInput = z.infer<typeof addDriveFolderInputSchema>;
export type EditDriveFolderInput = z.infer<typeof editDriveFolderInputSchema>;
export type AssignDriveFolderInput = z.infer<typeof assignDriveFolderInputSchema>;

// ---- views ----

export type DriveMountView = {
  vmId: string;
  agentName: string;
  mounted: boolean;
  active: string | null;
  cacheBytes: number | null;
  queuedUploads: number | null;
  /** Queued writes Drive has already refused at least once. */
  failingUploads: number | null;
  erroredFiles: number | null;
  outOfSpace: boolean | null;
  lastError: string | null;
  reportedAt: string | null;
};

export type DriveFolderView = {
  id: string;
  folderId: string;
  name: string;
  mode: "ro" | "rw";
  /** `https://drive.google.com/drive/folders/<id>`, so the row links back to Drive. */
  url: string;
  mounts: DriveMountView[];
};

export type DriveAccountView = {
  id: string;
  kind: "service_account" | "oauth" | "google_account";
  accountLabel: string | null;
  scope: string;
  canWrite: boolean;
  state: "pending" | "active" | "failed" | "removed";
  lastError: string | null;
};

/**
 * The organisation's Google account, as far as Drive folders care (T-78): can it be borrowed, and if
 * not, why not. Drawn from the `google_account` row, so this page needs no extra round trip to the
 * firewall to know whether to offer the option.
 */
export type DriveGoogleView = {
  connected: boolean;
  accountLabel: string | null;
  /** The Drive access consent granted. Null when Drive was not among the services. */
  driveScope: "full" | "readonly" | "file" | null;
  state: "pending" | "active" | "failed" | "removed" | null;
  lastError: string | null;
};

/**
 * Why the connected Google account cannot back Drive folders, in the sentence to show, or null when
 * it can. One place, so the dialog, the panel and the server cannot disagree about it.
 *
 * `drive.file` is the interesting one. It lets an agent read and write **only files it created**, so
 * `files.get` on a folder somebody made in Drive answers 404 and the mount comes up empty. It looks
 * like a tighter setting and is in fact an unusable one here, which is worth saying in full rather
 * than greying out a radio button.
 */
export function driveGoogleProblem(google: DriveGoogleView | null): string | null {
  if (!google || !google.state || google.state === "removed") {
    return "No Google account is connected, so there is no Drive access to use. Connect one on the Google page, with Drive ticked.";
  }
  if (google.state === "pending") return "Your firewall is still checking the Google account. You can use it once it is connected.";
  if (google.state === "failed" || !google.connected) return google.lastError ?? "Your Google account isn’t working. The Google page says why.";
  if (google.driveScope === null) return "Your Google account was connected without Drive access. Reconnect it on the Google page with Drive ticked.";
  if (google.driveScope === "file") {
    return 'Your Google account grants Drive as "Only its own files", so the agents can only see files they created. A folder you already have would mount empty. Reconnect it with Drive on "Read only" or “Full”.';
  }
  return null;
}

/** Whether the connected Google account can back a Drive folder mount at all. */
export function driveGoogleUsable(google: DriveGoogleView | null): boolean {
  return driveGoogleProblem(google) === null;
}

/** Whether it can back a read-write one. Only the full Drive scope can. */
export function driveGoogleCanWrite(google: DriveGoogleView | null): boolean {
  return driveGoogleUsable(google) && google?.driveScope === "full";
}

/**
 * What a connection can actually do **right now**, which for a borrowed one is not always what the
 * row says. Reconnecting Google with Drive on "Read only" narrows a Drive connection saved with the
 * write scope, and nothing writes to `drive_account` when that happens — so a stored scope read at
 * face value would have the page offering read-write folders the token cannot create a file in.
 *
 * Mirrors `DriveFirewall.effectiveScope()`; the firewall reports the same thing in its own summary,
 * and this is what the page shows between one firewall read and the next.
 */
export function driveEffectiveScope(kind: DriveAccountView["kind"], scope: string, google: DriveGoogleView | null): string {
  if (kind !== "google_account") return scope;
  // It backs nothing at all: `driveGoogleProblem` is what says so and `state` is already `failed`,
  // so leave the stored scope rather than invent a narrower one that reads as working.
  if (driveGoogleProblem(google)) return scope;
  return google?.driveScope === "full" ? scope : DRIVE_SCOPE_RO;
}

/** Said once, where a borrowed connection was narrowed under folders that were mounted read-write. */
export const DRIVE_NARROWED_TO_READONLY =
  'Your Google account now grants Drive as "Read only", so the folders you mounted read-write are mounted read-only. Reconnect it on the Google page with Drive on "Full" to get writes back.';

/** What the source in use is called, everywhere it is named. */
export function driveSourceName(kind: DriveAccountView["kind"]): string {
  return kind === "google_account" ? "your connected Google account" : "a service account key";
}

/** Shaped for `useFirewallChange`, which channels, model providers and integrations share. */
export type DriveChangeView = {
  id: string;
  kind: string;
  summary: string;
  status: "queued" | "awaiting_code" | "applied" | "failed" | "expired" | "cancelled";
  sentVia: string | null;
  attemptsLeft: number | null;
  expiresAt: string | null;
  error: string | null;
  tofu: boolean;
  createdAt: string;
  /** Queued for long enough that the console offers a cancel instead of a spinner. */
  stuck: boolean;
};

export type DriveView = {
  /** Null when the organisation has not connected a Google identity. */
  account: DriveAccountView | null;
  /** The org Google account, which is the other way to back a mount (T-78). */
  google: DriveGoogleView | null;
  folders: DriveFolderView[];
  agents: Array<{ vmId: string; name: string; displayName: string | null }>;
  /** False when this organisation has no firewall, which is where the whole feature lives. */
  firewallReady: boolean;
  /** False when the firewall's software predates the Drive commands. */
  firewallSupportsDrive: boolean;
  openChange: DriveChangeView | null;
  canManage: boolean;
  maxFolders: number;
  maxFoldersPerAgent: number;
};

/** A mount the box says is down, erroring or out of disk. "Not reported yet" is not a problem. */
export function driveMountHasProblem(m: DriveMountView): boolean {
  if (m.reportedAt === null) return false;
  return !!m.lastError || !!m.outOfSpace || !!m.failingUploads || !!m.erroredFiles || (!m.mounted && m.active !== "activating");
}

/**
 * Where Drive folders stand, in one line. The Integrations card and the top of the Drive folders page
 * both show it, so the two cannot disagree.
 */
export function driveStatusLine(view: DriveView): { text: string; tone: "allow" | "ask" | "block" | "muted"; problem?: string } {
  const account = view.account;
  if (!account || account.state === "removed") return { text: "Not set up", tone: "muted" };
  const borrowed = account.kind === "google_account";
  // A borrowed account's `failed` is derived, not stored: `runGetDrive` sets it whenever the Google
  // account cannot back a mount right now. So it is not "refused" — the connection was fine and the
  // credential under it moved — and what a person needs told is that the mounts went down with it.
  if (account.state === "failed") {
    return borrowed
      ? { text: "Your Google account isn’t working", tone: "block", problem: "The folders are unmounted until it works again." }
      : { text: "The key was refused", tone: "block" };
  }
  if (account.state === "pending") return { text: borrowed ? "Your firewall is checking the Google account" : "Your firewall is checking the key", tone: "ask" };
  const folders = view.folders.length;
  const agents = new Set(view.folders.flatMap((f) => f.mounts.map((m) => m.vmId))).size;
  const text = folders
    ? `${folders} ${folders === 1 ? "folder" : "folders"} on ${agents} ${agents === 1 ? "agent" : "agents"}`
    : "Connected, no folders yet";
  // `problem` is kept apart from `text` so the card's badge stays short enough not to wrap on a phone.
  // An error on an active account is a refused key REPLACEMENT (`settleRowsAfter`): the old key still
  // works and the folders are still mounted, so the counts stay and the refusal is the problem.
  //
  // A borrowed connection reaches here only with an error of its own — a refused RECONNECT, since a
  // broken Google account came out above as `failed` — so it is the same "the one you had still
  // works" story, in that source's words.
  if (account.lastError) {
    return borrowed
      ? { text, tone: "ask", problem: "The change was refused. The connection you had still works." }
      : { text, tone: "ask", problem: "The new key was refused. The old one still works." };
  }
  const problems = view.folders.reduce((n, f) => n + f.mounts.filter(driveMountHasProblem).length, 0);
  if (problems) return { text, tone: "ask", problem: `${problems} ${problems === 1 ? "mount has" : "mounts have"} a problem` };
  return { text, tone: "allow" };
}
