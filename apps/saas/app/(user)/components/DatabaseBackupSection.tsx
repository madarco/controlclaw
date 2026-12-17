import { Sec } from "@/app/(dashboard)/components/console-ui";
import { formatBytes as size, type BackupStatusView } from "@/lib/db/pglite-backup";

/** `2026-12-02 04:50 UTC`. */
function utc(iso: string): string {
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * Settings → Organization, on a self-hosted console whose database is a PGlite folder: when the last
 * nightly backup ran, its size, where backups are kept, and what went wrong with the last run, in
 * plain words (apps/saas/docs/pglite-backups.md). Every role sees it; the page blanks the folder for
 * members. Nothing anywhere else, the cloud included.
 */
export function DatabaseBackupSection({ view }: { view: BackupStatusView }) {
  return (
    <Sec title="Database backup" data-testid="database-backup-section" id="database-backup">
      <div className="flex flex-col gap-1.5 rounded-xl border border-line bg-surface p-4 text-[13.5px] text-ink-2 sm:p-5">
        {view.latestAt && view.latestBytes !== null ? (
          <span>
            <b className="font-semibold text-ink">Last backup {utc(view.latestAt)}</b>, {size(view.latestBytes)}.{" "}
            {view.kept === 1 ? "1 backup is" : `${view.kept} backups are`} kept
            {view.dir ? (
              <>
                {" "}
                in <code className="break-all font-mono text-[12.5px] text-ink">{view.dir}</code>
              </>
            ) : null}
            .
          </span>
        ) : (
          <span>
            <b className="font-semibold text-ink">No backup yet.</b> The console backs up its database every night (schedule{" "}
            <code className="font-mono text-[12.5px]">{view.schedule}</code>, UTC)
            {view.dir ? (
              <>
                {" "}
                into <code className="break-all font-mono text-[12.5px] text-ink">{view.dir}</code>
              </>
            ) : null}
            .
          </span>
        )}
        {view.running ? <span data-testid="database-backup-running">A backup is running now.</span> : null}
        {view.problem ? (
          <span className="text-block" data-testid="database-backup-problem">
            {view.problem}
          </span>
        ) : null}
        <span className="text-[12.5px]">
          A backup on the same disk as the database does not survive the loss of that disk: copy the backups to another machine. Restoring one
          is <code className="font-mono">pnpm db:restore</code>.
        </span>
      </div>
    </Sec>
  );
}
