"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ExternalLink, Loader2, ShieldAlert, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { cn } from "@/lib/utils";
import { driveGoogleCanWrite, driveGoogleProblem, driveGoogleUsable, parseServiceAccountKey, type DriveGoogleView } from "../lib/drive.schema";
import { ServiceAccountKeyField } from "./ServiceAccountKeyField";
import type { Busy } from "./useDriveChange";

/**
 * Connect the identity the mounts run as. Two routes, and the choice is the first thing the dialog
 * asks, because everything under it differs — including whether there is a Cloud console trip at all.
 *
 * **Your connected Google account** is the default and the recommendation, for one concrete reason:
 * it is the only one that can write to an ordinary My Drive folder. A service account owns no storage
 * of its own, so Drive refuses `files.create` there however the folder was shared, which makes
 * read-write a Workspace-only feature on that route. What the account costs is reach — the mount can
 * touch whatever that account's Drive scope allows — which is said here rather than in a doc.
 *
 * **A service account** stays as the advanced route, unchanged, with the whole guide in it. Nobody has
 * a key lying around and the steps are a dozen clicks in a console most customers have never opened,
 * so they are here, in order, with the exact menu names.
 */

export type DriveSource = "google_account" | "service_account";

const SA_STEPS = [
  "Open console.cloud.google.com and pick or create a project. Any project will do; it contains only this one account.",
  "Go to APIs & Services → Library, search for Google Drive API and enable it for that project.",
  "Go to IAM & Admin → Service Accounts → Create service account. Give it a name you will recognise, like controlclaw-agent. It needs no roles and no user access: skip both optional steps and press Done.",
  "Open the account you just made, go to the Keys tab, then Add key → Create new key → JSON. Your browser downloads a .json file.",
  "Drop that .json file below, or choose it. Your browser reads it, and the account’s address appears under it. The address ends in .iam.gserviceaccount.com.",
  "In Google Drive, right-click each folder you want the agent to use → Share, and paste that address. Choose Viewer for a read-only folder, or Editor for one the agent can change. Google will warn you it is not a Gmail account; that is expected.",
];

/**
 * The connected account's steps. Step 1 of the service-account list — share the folder with an
 * address — does not exist here: the account already has its own Drive, so there is nothing to share
 * and nothing to copy. What is left is genuinely three clicks.
 */
const GOOGLE_STEPS = [
  "Nothing to set up here: your Google account is already connected and your firewall already stores it.",
  "Open the folder you want in Google Drive and copy the address from your browser’s address bar.",
  "Connect below, then Add folder and paste that link. Repeat for each folder.",
];

const SA_PITFALLS = [
  "“The caller does not have permission” on a folder: it wasn’t shared with the service account’s address. Or it was shared with the wrong one. Check the address ends in .iam.gserviceaccount.com.",
  "The folder mounts but is empty: Google applied the address’s access to the folder, but not to its contents. Re-share the folder rather than individual files.",
  "“Google Drive API has not been used in project … before or it is disabled”: step 2 was skipped. Or it was done in another project than the key’s.",
  "A service account has no storage of its own. It only ever sees what was shared with it. That keeps this connection narrower than signing in with your own Google account.",
];

const GOOGLE_PITFALLS = [
  "The folder mounts but is empty: the Google account cannot see that folder. Open it while signed in as that account; if you cannot, share it with that address in Drive first.",
  "A read-write folder is refused when you add it: Google won’t let anything create files there. The cause is a folder somebody else shared read-only, or one under Computers in Drive for desktop. The API refuses those for everybody. Mount it read-only.",
  "“Google Drive API has not been used in project … before or it is disabled”. Your Google account’s Cloud project has the Drive API switched off. The Google page’s Enable button opens the right page.",
  "Your Google account stops working and the folders unmount together: they share one credential. The Google page says what Google refused.",
];

export type ConnectDriveSubmit =
  | { kind: "service_account"; key: string; subject: string; allowWrites: boolean }
  | { kind: "google_account"; allowWrites: boolean };

export function ConnectDriveDialog({
  open,
  replacing,
  google,
  currentKind,
  state,
  onSubmit,
  onClose,
}: {
  open: boolean;
  /** True when a connection already exists: the wording changes, the steps do not. */
  replacing: boolean;
  /** The org Google account, which decides whether the first option can be picked at all. */
  google: DriveGoogleView | null;
  /** Which source is in use now, so a reconnect opens on it rather than on the default. */
  currentKind: DriveSource | null;
  state: Busy;
  onSubmit: (input: ConnectDriveSubmit) => void;
  onClose: () => void;
}) {
  const googleProblem = driveGoogleProblem(google);
  const googleOk = driveGoogleUsable(google);
  const googleWritable = driveGoogleCanWrite(google);

  const [source, setSource] = useState<DriveSource>(googleOk ? "google_account" : "service_account");
  const [key, setKey] = useState("");
  const [subject, setSubject] = useState("");
  const [allowWrites, setAllowWrites] = useState(false);
  const [showSubject, setShowSubject] = useState(false);

  // Re-picked every time the dialog opens, not once on mount: the Google account can be connected in
  // another tab while this page is up, and a reconnect should land on the source already in use.
  useEffect(() => {
    if (!open) return;
    setSource(currentKind && (currentKind === "service_account" || googleOk) ? currentKind : googleOk ? "google_account" : "service_account");
  }, [open, currentKind, googleOk]);

  // Parsed as it arrives, dropped or pasted, so the address is confirmed back before anything is
  // sent and a wrong file is caught here rather than by Google a minute later.
  const parsed = key.trim() ? parseServiceAccountKey(key) : null;
  const account = parsed && typeof parsed !== "string" ? parsed.clientEmail : null;

  const borrowing = source === "google_account";
  // Writes are only offerable when Google granted the full Drive scope; a read-only grant cannot be
  // widened without a new consent, so the box says so rather than failing on the server.
  const canAskForWrites = borrowing ? googleWritable : true;
  const ready = borrowing ? googleOk : !!account;

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[620px]" data-testid="drive-connect-dialog">
        <DialogHeader>
          <DialogTitle>{replacing ? "Change how Drive folders connect" : "Connect Drive folders"}</DialogTitle>
          <DialogDescription>
            Your agents mount the folders you choose as ordinary directories. Whichever identity you pick, your firewall stores it and the
            agents never get it: a box receives only a folder ID and a placeholder string.
          </DialogDescription>
        </DialogHeader>

        <div>
          <Label>Which Google identity the mounts use</Label>
          <RadioGroup className="mt-1.5 space-y-2" value={source} onValueChange={(v) => setSource(v as DriveSource)} data-testid="drive-source">
            <label className={cn("flex items-start gap-2.5 rounded-xl border p-3 text-[13.5px]", borrowing ? "border-brand-border bg-brand-soft" : "border-line")}>
              <RadioGroupItem value="google_account" className="mt-0.5" disabled={!googleOk} data-testid="drive-source-google" />
              <span className={googleOk ? "" : "opacity-70"}>
                <span className="font-medium text-ink">Use your connected Google account</span>
                {googleOk ? <span className="ml-1.5 rounded bg-allow/15 px-1.5 py-0.5 text-[11.5px] text-allow">Recommended</span> : null}
                {googleOk && google?.accountLabel ? <span className="ml-1.5 font-mono text-[12px] text-ink-2">{google.accountLabel}</span> : null}
                <span className="mt-0.5 block text-[13px] text-ink-2">
                  Nothing to create. It is the only way an agent can <strong className="font-semibold text-ink">change</strong> files in an ordinary
                  My Drive folder, because that account owns storage and a service account doesn’t.
                </span>
              </span>
            </label>

            <label className={cn("flex items-start gap-2.5 rounded-xl border p-3 text-[13.5px]", !borrowing ? "border-brand-border bg-brand-soft" : "border-line")}>
              <RadioGroupItem value="service_account" className="mt-0.5" data-testid="drive-source-key" />
              <span>
                <span className="font-medium text-ink">Advanced: use a service account</span>
                <span className="mt-0.5 block text-[13px] text-ink-2">
                  A key you create in your own Google Cloud project. Narrower: the identity owns nothing and sees only the folders you share with
                  its address. It can write only to a folder on a shared drive, which needs Google Workspace.
                </span>
              </span>
            </label>
          </RadioGroup>
          {googleProblem ? (
            <div className="mt-2 flex gap-2.5 rounded-xl border border-ask-border bg-ask-soft px-3 py-2.5 text-[13px] text-ask-fg" data-testid="drive-google-unavailable">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                {googleProblem}{" "}
                <Link href="/dashboard/integrations/google" className="font-medium underline" data-testid="drive-to-google">
                  Open the Google page →
                </Link>
              </div>
            </div>
          ) : null}
        </div>

        {/* What the choice actually costs, said before it is made rather than in a doc. */}
        {borrowing ? (
          <div className="flex gap-2.5 rounded-xl border border-ask-border bg-ask-soft px-4 py-3 text-[13px] text-ask-fg" data-testid="drive-google-warning">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="space-y-1">
              <p>
                <strong className="font-semibold">A mounted folder gets that account&apos;s Drive access, not just that folder.</strong> The agent’s
                box has no credential and can’t read the token. But it can ask your firewall for any Drive call the token allows. The token
                is your Google account’s, so that covers every file the account can see.
              </p>
              <p>
                This is why we suggest a Google account made for the agents, with only what they need shared into it. A folder shared
                <em> with</em> that account is reachable; the rest of your own Drive isn’t.
              </p>
            </div>
          </div>
        ) : null}

        <div className="rounded-xl border border-line bg-bg-2 p-4" data-testid="drive-connect-guide">
          <div className="text-[13.5px] font-semibold text-ink">{borrowing ? "How it goes" : "Before you start"}</div>
          <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-[13px] text-ink-2">
            {(borrowing ? GOOGLE_STEPS : SA_STEPS).map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          {borrowing ? null : (
            <a
              className="mt-3 inline-flex items-center gap-1 text-[13px] text-accent hover:underline"
              href="https://developers.google.com/workspace/guides/create-credentials#service-account"
              target="_blank"
              rel="noreferrer"
            >
              Google’s own instructions <ExternalLink className="h-3.5 w-3.5" />
            </a>
          )}
        </div>

        <div className="space-y-3">
          {borrowing ? (
            googleOk ? (
              <div className="flex items-center gap-1.5 rounded-xl border border-allow-border bg-allow-soft px-3 py-2.5 text-[13px] text-allow-fg" data-testid="drive-google-ready">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                <span>
                  Ready to use <span className="font-mono text-[12.5px]">{google?.accountLabel ?? "your Google account"}</span>. Nothing is sent
                  anywhere: your firewall already stores this credential.
                </span>
              </div>
            ) : null
          ) : (
            <ServiceAccountKeyField value={key} onChange={setKey} />
          )}

          <label className="flex items-start gap-2.5 text-[13.5px] text-ink">
            <Checkbox
              checked={allowWrites && canAskForWrites}
              disabled={!canAskForWrites}
              onCheckedChange={(v) => setAllowWrites(v === true)}
              data-testid="drive-allow-writes"
              className="mt-0.5"
            />
            <span className={canAskForWrites ? "" : "opacity-60"}>
              Let agents change files
              <span className="block text-[13px] text-ink-2">
                {canAskForWrites
                  ? borrowing
                    ? "Needed only for a folder you mount read-write. A delete goes to your Drive bin, so it is recoverable there."
                    : "Needed only for a folder you mount read-write. Without it every folder is read-only, whatever you shared in Drive."
                  : 'Your Google account grants Drive as "Read only", so nothing here can change a file. Reconnect it on the Google page with Drive on "Full" first.'}
              </span>
            </span>
          </label>

          {!borrowing && showSubject ? (
            <div>
              <Label htmlFor="drive-subject">Act as this Workspace user (optional)</Label>
              <Input
                id="drive-subject"
                data-testid="drive-subject"
                className="mt-1"
                placeholder="you@your-company.com"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
              />
              <p className="mt-1 text-[13px] text-ink-2">
                Only if you set up domain-wide delegation in the Workspace admin console. Leave it empty and the connection acts as
                the service account itself, which is what almost everybody wants.
              </p>
            </div>
          ) : !borrowing ? (
            <button type="button" className="text-[13px] text-ink-2 underline hover:text-ink" onClick={() => setShowSubject(true)}>
              I use domain-wide delegation
            </button>
          ) : null}

          <details className="rounded-xl border border-line bg-surface px-4 py-3">
            <summary className="cursor-pointer text-[13.5px] font-semibold text-ink">If something goes wrong</summary>
            <ul className="mt-2 list-disc space-y-1.5 pl-5 text-[13px] text-ink-2">
              {(borrowing ? GOOGLE_PITFALLS : SA_PITFALLS).map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </details>
        </div>

        {state.error ? (
          <p className="text-[13px] text-block" data-testid="drive-connect-error">
            {state.error}
          </p>
        ) : null}

        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={state.busy}>
            Cancel
          </Button>
          <Button
            data-testid="drive-connect-submit"
            disabled={state.busy || !ready}
            onClick={() =>
              onSubmit(
                borrowing
                  ? { kind: "google_account", allowWrites: allowWrites && canAskForWrites }
                  : { kind: "service_account", key: key.trim(), subject: subject.trim(), allowWrites },
              )
            }
          >
            {state.busy ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
            {replacing ? "Reconnect" : "Connect Drive folders"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
