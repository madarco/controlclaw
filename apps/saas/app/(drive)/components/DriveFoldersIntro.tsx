import Link from "next/link";
import { StatusLine } from "@/app/(dashboard)/components/console-ui";
import { driveStatusLine, type DriveView } from "../lib/drive.schema";

const STATUS_TONE = { allow: "ok", ask: "warn", block: "err", muted: "neutral" } as const;

/**
 * The top of the Drive folders page: where things stand (the same line the Integrations card shows)
 * and which credential the mounts run as.
 *
 * That second line used to say Drive folders never use the Google account, which people kept getting
 * wrong the other way. Since T-78 they can, so it says which of the two is in use — or, before
 * anything is connected, that there is a choice and what it turns on.
 *
 * The panel renders it from its own polled view, so it moves with the list under it.
 */
export function DriveFoldersIntro({ drive }: { drive: DriveView }) {
  const line = driveStatusLine(drive);
  const account = drive.account && drive.account.state !== "removed" ? drive.account : null;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
      <StatusLine tone={STATUS_TONE[line.tone]} data-testid="drive-page-status">
        <b>{line.text}</b>
        {line.problem ? ` · ${line.problem}` : null}
      </StatusLine>
      <p className="max-w-[72ch] text-[13px] text-ink-2" data-testid="drive-page-source">
        {account?.kind === "google_account" ? (
          <>
            These mounts use the Google account you connected, so they reach what its Drive access allows. The credential is stored on your
            firewall.{" "}
            <Link href="/dashboard/integrations/google" className="underline hover:text-ink">
              Google page
            </Link>
          </>
        ) : account ? (
          <>
            These mounts use a service account key from your own Google Cloud project. They see only the folders you shared with its
            address, not your Google account’s Drive.
          </>
        ) : (
          <>
            Two ways to connect. The Google account you already connected can also <strong className="font-semibold text-ink">change</strong>{" "}
            files in an ordinary Drive folder. A service account key of your own is narrower, but read-only outside Google Workspace.
          </>
        )}
      </p>
    </div>
  );
}
