import { OfficialCard } from "@/app/(integrations)/components/OfficialCard";
import { driveStatusLine, type DriveView } from "../lib/drive.schema";

/** A credential exists, in whatever state: the card offers Manage rather than Set up. */
export function driveSetUp(drive: Pick<DriveView, "account">): boolean {
  return !!drive.account && drive.account.state !== "removed";
}

/** Set up and working: the card's Connected pill and the page's "N of 4 connected". */
export function driveConnected(drive: DriveView): boolean {
  return driveSetUp(drive) && driveStatusLine(drive).tone === "allow";
}

/**
 * The Drive folders card on the Integrations page, next to the Google account card. Like that card
 * it owns nothing: it says where Drive folders stand and opens `/dashboard/integrations/drive-folders`.
 *
 * It is its own card, not a row inside the Google setup, because a Drive folder is its own decision:
 * it can borrow the connected Google account, but it does not have to, and people who saw folders
 * inside the Google setup thought they had to connect an account first.
 */
export function DriveFoldersCard({ drive }: { drive: DriveView }) {
  const account = driveSetUp(drive) ? drive.account : null;
  const line = driveStatusLine(drive);
  const error = account?.lastError ?? null;
  const mounted = new Set(drive.folders.flatMap((f) => f.mounts.map((m) => m.vmId)));

  return (
    <OfficialCard
      href="/dashboard/integrations/drive-folders"
      data-testid="drive-card"
      name="Google Drive folders"
      // What it uses, because the two credentials reach different things and the card is where
      // most people first read about it. Before anything is connected it names both.
      tag={
        account
          ? account.kind === "google_account"
            ? "Folders as directories · your Google account"
            : "Folders as directories · a service account key"
          : "Folders as directories"
      }
      mark="D"
      color="#0f9d58"
      setUp={!!account}
      connected={driveConnected(drive)}
      can={["Mount chosen folders", account && !account.canWrite ? "Read files" : "Read and write files", "Nothing outside them"]}
      status={line}
      account={account?.accountLabel}
      accountTestId="drive-card-label"
      details={
        <>
          {line.problem ? (
            <span className="text-ask-fg" data-testid="drive-card-problem">
              {line.problem}
            </span>
          ) : null}
          {drive.folders.length ? (
            <span className="min-w-0 truncate text-ink-2" data-testid="drive-card-folders">
              {drive.folders.map((f) => f.name).join(" · ")}
            </span>
          ) : null}
          {error ? (
            <span className="line-clamp-2 text-block-fg" data-testid="drive-card-error">
              {error}
            </span>
          ) : null}
        </>
      }
      hint="Uses your connected Google account, or a service account key of your own."
      agents={drive.agents.filter((a) => mounted.has(a.vmId)).map((a) => ({ id: a.vmId, name: a.displayName || a.name }))}
    />
  );
}
