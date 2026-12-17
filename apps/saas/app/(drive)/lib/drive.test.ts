/**
 * Unit tests for the pure Drive folder logic (no DB calls).
 * Run: npx tsx "app/(drive)/lib/drive.test.ts"
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import {
  addDriveFolderInputSchema,
  connectDriveInputSchema,
  DRIVE_SCOPE_RO,
  DRIVE_SCOPE_RW,
  driveEffectiveScope,
  driveFolderNameSchema,
  driveGoogleCanWrite,
  driveGoogleProblem,
  driveGoogleUsable,
  driveStatusLine,
  extractFolderId,
  OAUTH_CLIENT_FILE_MESSAGE,
  parseServiceAccountKey,
  type DriveGoogleView,
  type DriveView,
} from "./drive.schema";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
};

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const keyJson = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "service_account",
    project_id: "acme-1",
    client_email: "agent@acme-1.iam.gserviceaccount.com",
    private_key: PEM,
    token_uri: "https://oauth2.googleapis.com/token",
    ...over,
  });

console.log("drive folders (control plane)");

t("a folder id comes out of whatever somebody pastes", () => {
  const id = "1AbCdEfGhIjKlMnOpQrStUvWxYz";
  assert.equal(extractFolderId(id), id);
  assert.equal(extractFolderId(`https://drive.google.com/drive/folders/${id}`), id);
  assert.equal(extractFolderId(`https://drive.google.com/drive/folders/${id}?usp=sharing`), id);
  // A shared folder's link carries a resource key after the id.
  assert.equal(extractFolderId(`https://drive.google.com/drive/folders/${id}?resourcekey=0-abc&usp=sharing`), id);
  assert.equal(extractFolderId(`  https://drive.google.com/drive/u/2/folders/${id}  `), id);
  // The older share-dialog shape.
  assert.equal(extractFolderId(`https://drive.google.com/open?id=${id}`), id);
});

t("the Share dialog's Copy link forms all give the folder id", () => {
  const id = "1AbCdEfGhIjKlMnOpQrStUvWxYz";
  // What "Copy link" hands out today, and the variant a signed-in second account gets.
  assert.equal(extractFolderId(`https://drive.google.com/drive/folders/${id}?usp=share_link`), id);
  assert.equal(extractFolderId(`https://drive.google.com/drive/u/0/folders/${id}?usp=sharing`), id);
  assert.equal(extractFolderId(`https://drive.google.com/drive/u/1/folders/${id}?resourcekey=0-abc&usp=drive_link`), id);
  // The address bar of a folder opened from a shared drive, and from the mobile site.
  assert.equal(extractFolderId(`https://drive.google.com/drive/mobile/folders/${id}`), id);
  // The `open?id=` form, with the query parameters a share dialog adds.
  assert.equal(extractFolderId(`https://drive.google.com/open?id=${id}&usp=sharing`), id);
  assert.equal(extractFolderId(`https://drive.google.com/open?usp=drive_fs&id=${id}`), id);
  assert.equal(extractFolderId(`https://drive.google.com/drive/u/0/open?id=${id}`), id);
});

t("something that is not a folder link is refused, not half-read", () => {
  for (const bad of ["", "   ", "https://drive.google.com/", "https://drive.google.com/file/d/short/view", "my documents", "https://example.com/drive/folders/tooshort"]) {
    assert.equal(extractFolderId(bad), null, JSON.stringify(bad));
  }
  // A FILE link, not a folder: the id is well-formed but it is not what was asked for, and mounting
  // it would fail on the box with nothing useful to say.
  assert.equal(extractFolderId("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view"), null);
});

t("a service account key is split into the three fields the firewall wants", () => {
  const parsed = parseServiceAccountKey(keyJson());
  assert.notEqual(typeof parsed, "string");
  if (typeof parsed === "string") return;
  assert.equal(parsed.clientEmail, "agent@acme-1.iam.gserviceaccount.com");
  assert.equal(parsed.tokenUri, "https://oauth2.googleapis.com/token");
  assert.match(parsed.privateKey, /PRIVATE KEY/);
});

t("the wrong file says what is wrong with it", () => {
  assert.match(String(parseServiceAccountKey("not json")), /isn’t the JSON key file/);
  // What you get from `gcloud auth application-default login`, which people reach for first.
  assert.match(String(parseServiceAccountKey(JSON.stringify({ type: "authorized_user", client_id: "x" }))), /gcloud user credential/);
  assert.match(String(parseServiceAccountKey(JSON.stringify({ type: "external_account" }))), /not a service account key/);
  assert.match(String(parseServiceAccountKey(keyJson({ client_email: "" }))), /client_email/);
  assert.match(String(parseServiceAccountKey(keyJson({ private_key: "nope" }))), /private_key/);
  // A key pointing its exchange somewhere that is not Google would send the assertion there.
  assert.match(String(parseServiceAccountKey(keyJson({ token_uri: "https://evil.example/token" }))), /token_uri isn’t Google’s/);
});

t("the OAuth client file is named as the other integration's file", () => {
  // Both files come from the same Cloud console, so this is the wrong file people most often have.
  const client = JSON.stringify({ web: { client_id: "1-a.apps.googleusercontent.com", client_secret: "GOCSPX-x" } });
  assert.equal(parseServiceAccountKey(client), OAUTH_CLIENT_FILE_MESSAGE);
  assert.equal(parseServiceAccountKey(JSON.stringify({ installed: { client_id: "x" } })), OAUTH_CLIENT_FILE_MESSAGE);
});

t("JSON that is not an object is refused, not thrown on", () => {
  for (const raw of ["null", "3", '"text"', "[]"]) assert.match(String(parseServiceAccountKey(raw)), /not a service account key/, raw);
});

t("the client_email has to be a service account address", () => {
  assert.match(String(parseServiceAccountKey(keyJson({ client_email: "me@gmail.com" }))), /\.gserviceaccount\.com/);
  assert.match(String(parseServiceAccountKey(keyJson({ client_email: "agent@acme.iam.gserviceaccount.com.evil.example" }))), /not a service account address/);
  assert.match(String(parseServiceAccountKey(keyJson({ client_email: "agent@notgserviceaccount.com" }))), /not a service account address/);
  // The Compute Engine and App Engine defaults are service accounts too, with keys of their own.
  for (const email of ["123456-compute@developer.gserviceaccount.com", "acme-1@appspot.gserviceaccount.com"]) {
    assert.notEqual(typeof parseServiceAccountKey(keyJson({ client_email: email })), "string", email);
  }
});

t("the status line says where Drive folders stand", () => {
  const view: DriveView = {
    account: null,
    google: null,
    folders: [],
    agents: [],
    firewallReady: true,
    firewallSupportsDrive: true,
    openChange: null,
    canManage: true,
    maxFolders: 8,
    maxFoldersPerAgent: 4,
  };
  assert.equal(driveStatusLine(view).text, "Not set up");
  const account = { id: "a", kind: "service_account" as const, accountLabel: "x@y.iam.gserviceaccount.com", scope: "", canWrite: false, state: "active" as const, lastError: null };
  assert.equal(driveStatusLine({ ...view, account }).text, "Connected, no folders yet");
  assert.equal(driveStatusLine({ ...view, account: { ...account, state: "pending" } }).tone, "ask");
  assert.equal(driveStatusLine({ ...view, account: { ...account, state: "failed" } }).tone, "block");
  // A refused replacement leaves the old key working: the counts stay, the refusal is the problem.
  const refused = driveStatusLine({ ...view, account: { ...account, lastError: "Invalid JWT Signature" } });
  assert.equal(refused.text, "Connected, no folders yet");
  assert.equal(refused.tone, "ask");
  assert.match(String(refused.problem), /old one still works/);
  const mount = (vmId: string, over = {}) => ({
    vmId,
    agentName: vmId,
    mounted: true,
    active: "active",
    cacheBytes: 0,
    queuedUploads: 0,
    failingUploads: 0,
    erroredFiles: 0,
    outOfSpace: false,
    lastError: null,
    reportedAt: "2026-09-27T10:00:00Z",
    ...over,
  });
  const folder = (id: string, mounts: ReturnType<typeof mount>[]) => ({ id, folderId: id, name: id, mode: "ro" as const, url: "", mounts });
  // Agents are counted once however many folders they mount.
  const two = { ...view, account, folders: [folder("a", [mount("vm1"), mount("vm2")]), folder("b", [mount("vm1")])] };
  assert.deepEqual(driveStatusLine(two), { text: "2 folders on 2 agents", tone: "allow" });
  const broken = { ...view, account, folders: [folder("a", [mount("vm1", { mounted: false, active: "failed", lastError: "the mount is failed" })])] };
  assert.deepEqual(driveStatusLine(broken), { text: "1 folder on 1 agent", tone: "ask", problem: "1 mount has a problem" });
  // A box that has not reported yet is not a problem, only not known.
  const fresh = { ...view, account, folders: [folder("a", [mount("vm1", { mounted: false, active: null, reportedAt: null })])] };
  assert.equal(driveStatusLine(fresh).tone, "allow");
});

t("a missing token_uri falls back to Google's, because older keys omit it", () => {
  const parsed = parseServiceAccountKey(JSON.stringify({ type: "service_account", client_email: "a@b.iam.gserviceaccount.com", private_key: PEM }));
  assert.notEqual(typeof parsed, "string");
  if (typeof parsed === "string") return;
  assert.equal(parsed.tokenUri, "https://oauth2.googleapis.com/token");
});

t("a folder name has to work as a directory name", () => {
  for (const ok of ["Notes", "Team Docs", "Board-Papers", "a_b", "Q3"]) {
    assert.equal(driveFolderNameSchema.safeParse(ok).success, true, ok);
  }
  for (const bad of ["", "   ", "../etc", "a/b", ".hidden", "-leading", "x".repeat(41), "Ünicode", "a;rm -rf /"]) {
    assert.equal(driveFolderNameSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  // Trimmed before it is checked, so a pasted name with spaces round it is accepted and stored
  // clean — the box refuses a trailing space outright, so it must never get one.
  assert.equal(driveFolderNameSchema.parse("  Notes  "), "Notes");
});

t("connecting defaults to read-only, and the key is validated by the schema", () => {
  const ok = connectDriveInputSchema.safeParse({ kind: "service_account", key: keyJson() });
  assert.equal(ok.success, true);
  if (ok.success) assert.equal(ok.data.allowWrites, false, "writes are asked for, never assumed");
  const bad = connectDriveInputSchema.safeParse({ kind: "service_account", key: JSON.stringify({ type: "authorized_user" }) });
  assert.equal(bad.success, false);
});

t("the two credential sources cannot be mixed up on the wire", () => {
  // Borrowing the Google account takes no key, and must not: that credential is already on the
  // firewall and has never been here (T-78).
  const borrowed = connectDriveInputSchema.safeParse({ kind: "google_account" });
  assert.equal(borrowed.success, true);
  if (borrowed.success) {
    assert.equal(borrowed.data.kind, "google_account");
    assert.equal(borrowed.data.allowWrites, false);
    assert.equal("key" in borrowed.data, false, "a borrowed connection carries no key");
  }
  // A service account without one is refused rather than half-handled.
  assert.equal(connectDriveInputSchema.safeParse({ kind: "service_account" }).success, false);
  // And an unknown source is not a default.
  assert.equal(connectDriveInputSchema.safeParse({ kind: "oauth", key: keyJson() }).success, false);
  assert.equal(connectDriveInputSchema.safeParse({ key: keyJson() }).success, false, "the source is always said out loud");
});

t("whether the connected Google account can back a mount, and why not when it cannot", () => {
  const full: DriveGoogleView = { connected: true, accountLabel: "agents@acme.com", driveScope: "full", state: "active", lastError: null };
  assert.equal(driveGoogleProblem(full), null);
  assert.equal(driveGoogleUsable(full), true);
  assert.equal(driveGoogleCanWrite(full), true);

  // Read-only backs a mount, and only a read-only one.
  const ro = { ...full, driveScope: "readonly" as const };
  assert.equal(driveGoogleUsable(ro), true);
  assert.equal(driveGoogleCanWrite(ro), false);

  // `drive.file` looks tighter and is unusable: the agents see only files they created, so a folder
  // somebody already has mounts empty. Said in full rather than greyed out quietly.
  const file = { ...full, driveScope: "file" as const };
  assert.equal(driveGoogleUsable(file), false);
  assert.match(String(driveGoogleProblem(file)), /Only its own files/);
  assert.match(String(driveGoogleProblem(file)), /Read only/);

  // A connection saved with the write scope while Google has since been narrowed to "Read only".
  // Nothing was written to the drive_account row when that happened, so the effective scope is what
  // the page has to go by — otherwise it offers read-write folders the token cannot create a file in.
  assert.equal(driveEffectiveScope("google_account", DRIVE_SCOPE_RW, full), DRIVE_SCOPE_RW);
  assert.equal(driveEffectiveScope("google_account", DRIVE_SCOPE_RW, ro), DRIVE_SCOPE_RO);
  // A service account's scope is its own; no Google account narrows it.
  assert.equal(driveEffectiveScope("service_account", DRIVE_SCOPE_RW, ro), DRIVE_SCOPE_RW);
  // And when the account backs nothing at all, `driveGoogleProblem` is what says so: the stored
  // scope is left alone rather than narrowed into something that would read as a working connection.
  assert.equal(driveEffectiveScope("google_account", DRIVE_SCOPE_RW, file), DRIVE_SCOPE_RW);

  assert.match(String(driveGoogleProblem({ ...full, driveScope: null })), /without Drive access/);
  assert.match(String(driveGoogleProblem(null)), /No Google account is connected/);
  assert.match(String(driveGoogleProblem({ ...full, state: "removed" })), /No Google account is connected/);
  assert.match(String(driveGoogleProblem({ ...full, state: "pending" })), /still checking/);
  // A dead account lends Google's own reason, so the Drive page does not invent one.
  assert.equal(driveGoogleProblem({ ...full, connected: false, state: "failed", lastError: "Token has been expired or revoked." }), "Token has been expired or revoked.");
  // And when it has no reason to lend, there is still a sentence.
  assert.match(String(driveGoogleProblem({ ...full, connected: false, state: "failed", lastError: null })), /isn’t working/);
});

t("the status line names the credential that is in trouble", () => {
  const view: DriveView = {
    account: null,
    google: null,
    folders: [],
    agents: [],
    firewallReady: true,
    firewallSupportsDrive: true,
    openChange: null,
    canManage: true,
    maxFolders: 8,
    maxFoldersPerAgent: 4,
  };
  const borrowed = { id: "a", kind: "google_account" as const, accountLabel: "agents@acme.com", scope: "", canWrite: false, state: "active" as const, lastError: null };
  assert.equal(driveStatusLine({ ...view, account: { ...borrowed, state: "pending" } }).text, "Your firewall is checking the Google account");

  // `failed` on a borrowed account is DERIVED: `runGetDrive` sets it whenever the Google account
  // cannot back a mount right now. Nothing was refused, so the line says what actually happened and
  // that the mounts went down with it.
  const dead = driveStatusLine({ ...view, account: { ...borrowed, state: "failed", lastError: "Token has been expired or revoked." } });
  assert.equal(dead.text, "Your Google account isn’t working");
  assert.equal(dead.tone, "block");
  assert.match(String(dead.problem), /folders are unmounted/);

  // An error on an account still ACTIVE is the other animal: a reconnect the firewall refused, with
  // the connection you had still up. Same shape as the service account's refused replacement key.
  const refused = driveStatusLine({ ...view, account: { ...borrowed, lastError: "Google refused the connection." } });
  assert.equal(refused.tone, "ask");
  assert.match(String(refused.problem), /connection you had still works/);
});

t("adding a folder defaults to read-only and no agents", () => {
  const parsed = addDriveFolderInputSchema.safeParse({ folder: "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz", name: "Notes" });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  assert.equal(parsed.data.mode, "ro");
  assert.deepEqual(parsed.data.vmIds, []);
});

t("a folder link that is not one is refused with a sentence, not a regex", () => {
  const parsed = addDriveFolderInputSchema.safeParse({ folder: "my shared folder", name: "Notes" });
  assert.equal(parsed.success, false);
  if (parsed.success) return;
  assert.match(parsed.error.issues[0].message, /Copy link in the folder’s Share dialog/);
});

console.log(fails === 0 ? "\n✨ all passed" : `\n💥 ${fails} failed`);
process.exit(fails === 0 ? 0 : 1);
