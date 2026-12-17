"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, KeyRound, Loader2, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FIREWALL_RESTORE_PHRASE, formatBytes, type BackupView, type FirewallRestoreView, type RecoverCliView } from "../lib/backups.schema";
import type { DiskSealsView } from "../lib/disk-seals";
import { RecoverCliCard } from "./RecoverCliCard";
import { inspectRecoveryKey, rewrapForFirewall, typedSavedPhrase } from "../lib/recovery-key";
import { RecoveryKeyReveal } from "./RecoveryKeyReveal";
import { useNewRecoveryKey } from "./useNewRecoveryKey";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";

/**
 * The dialogs of the Backups pages. They hold form state and, uniquely in this app, they hold a
 * secret: the recovery key is generated in `RecoveryKeyDialog` and pasted into `RestoreDialog`, and
 * in neither case does it leave the page. The panels own the RPC calls.
 */

type Busy = { busy: boolean; error: string | null; note: string | null };

/**
 * The one thing the web path asks an owner to take on trust, said out loud wherever it is offered.
 *
 * This page is served by ControlClaw, and what it does with a pasted recovery key is seal the
 * backup's data key to a public key this page supplied. The `rewrapForFirewall` check makes the
 * page refuse a key that does not hash to the fingerprint it displayed — but it displayed both.
 * The only check that is not ours is the serial console, so the disclaimer names it, and the
 * command line above it is the path where none of this applies.
 */
function WebPathDisclaimer({ fingerprint }: { fingerprint: string | null }) {
  return (
    <div className="flex gap-2 rounded-[10px] border border-block-border bg-block-soft px-3.5 py-2.5 text-[12.5px] text-block" data-testid="backup-web-path-disclaimer">
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span>
        If ControlClaw were compromised, it could show you a different key and read this backup. Compare the fingerprint{" "}
        <span className="font-mono text-ink">{fingerprint ?? "not known yet"}</span> with your firewall’s console.
      </span>
    </div>
  );
}

/**
 * Where the recovery key goes. Paste the key, paste the whole downloaded file, or drop the file on
 * it: `parseRecoveryKey` reads the `ccrk1 …` part out of whatever arrives. The file is read here,
 * in the page, and never uploaded.
 */
function RecoveryKeyField({ id, value, onChange, testId }: { id: string; value: string; onChange: (v: string) => void; testId: string }) {
  const [over, setOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const readFile = (file: File | undefined) => {
    if (!file) return;
    void file.text().then((text) => onChange(text));
  };
  return (
    <div
      className={`grid gap-1.5 rounded-[10px] ${over ? "outline outline-2 outline-dashed outline-accent" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        readFile(e.dataTransfer.files?.[0]);
      }}
    >
      <Textarea
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="ccrk1-… (or drop the key file here)"
        rows={3}
        spellCheck={false}
        className="font-mono text-[12.5px]"
        data-testid={testId}
      />
      <div className="text-[12px] text-ink-2">
        Paste the key, or the whole file you downloaded.{" "}
        <button type="button" className="underline underline-offset-2 hover:text-ink" onClick={() => fileInput.current?.click()}>
          Choose the file
        </button>
        <input ref={fileInput} type="file" accept=".txt,text/plain" className="hidden" onChange={(e) => readFile(e.target.files?.[0])} data-testid={`${testId}-file`} />
      </div>
    </div>
  );
}

function StatusLine({ state }: { state: Busy }) {
  if (state.error) {
    return (
      <div className="flex gap-2 rounded-[10px] border border-block-border bg-block-soft px-3.5 py-2.5 text-[12.5px] text-block" data-testid="backup-dialog-error">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>{state.error}</span>
      </div>
    );
  }
  if (state.note) {
    return (
      <div className="flex items-center gap-2 text-[12.5px] text-ink-2">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        {state.note}
      </div>
    );
  }
  return null;
}

/**
 * What replacing the key does to the boxes' disks, said before the owner confirms: how many are
 * sealed to the new key, which are not reporting now and so are done later, that the previous key has to be
 * kept until then, and what a replacement does not do (docs/plans/recovery-key-reseal.md).
 */
function ReplaceDisksNote({ disks }: { disks: DiskSealsView }) {
  const n = disks.total;
  return (
    <div className="grid gap-1.5 rounded-[10px] border border-line bg-bg-2 px-3.5 py-3 text-[12.5px] text-ink-2" data-testid="backup-recovery-key-disks">
      <span>
        <strong className="font-semibold text-ink">
          Your firewall then seals the {n === 1 ? "disk of 1 box" : `disks of ${n} boxes`} to this key.
        </strong>{" "}
        Keep your previous recovery key until every box shows the new one on this page.
      </span>
      {disks.offNow.length > 0 ? (
        <span data-testid="backup-recovery-key-disks-off">
          Not reporting now: {disks.offNow.join(", ")}. {disks.offNow.length === 1 ? "It is" : "They are"} sealed to the new key after{" "}
          {disks.offNow.length === 1 ? "it is" : "they are"} back, and {disks.offNow.length === 1 ? "opens" : "open"} with the previous key until then.
        </span>
      ) : null}
      <span>
        This is for a lost key, not a leaked one. Someone who has the previous key and an old copy of a box’s sealed passphrase can still open
        that box’s disk.
      </span>
    </div>
  );
}

/**
 * Turning backups on. The key is made here, in the browser, and this is the only time anyone will
 * ever see it — so the dialog will not let someone past it until they have typed that they saved it.
 * That friction is the point: the alternative is a support conversation that ends in "your data is
 * gone and we cannot help".
 */
export function RecoveryKeyDialog({
  open,
  replace,
  disks = null,
  state,
  onClose,
  onSubmit,
}: {
  open: boolean;
  /** Replacing an existing key: the warning is different, because old backups stay on the old key. */
  replace: boolean;
  /** Replacing: the boxes whose disks the firewall then seals to the new key. Null when there are none. */
  disks?: DiskSealsView | null;
  state: Busy;
  onClose: () => void;
  /** Both public halves. The secret stays in this component and dies with it. */
  onSubmit: (keys: { recoveryPublicKey: string; recoverySigningPublicKey: string }) => void;
}) {
  const { recoveryKey: key, failed } = useNewRecoveryKey(open);
  const [typed, setTyped] = useState("");
  useEffect(() => {
    if (!open) setTyped("");
  }, [open]);

  const confirmed = typedSavedPhrase(typed);

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !state.busy && onClose()}>
      <DialogContent className="sm:max-w-[560px]" data-testid="backup-dialog-recovery-key">
        <DialogHeader>
          <DialogTitle>{replace ? "Make a new recovery key" : "Your backup recovery key"}</DialogTitle>
          <DialogDescription>
            Opens your backups after a firewall rebuild. Made in your browser, never sent to ControlClaw.
          </DialogDescription>
        </DialogHeader>

        <RecoveryKeyReveal recoveryKey={key} failed={failed} typed={typed} onTypedChange={setTyped} replace={replace} />
        {replace && disks && key ? <ReplaceDisksNote disks={disks} /> : null}

        <StatusLine state={state} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={state.busy}>
            Cancel
          </Button>
          <Button
            onClick={() => key && onSubmit({ recoveryPublicKey: key.publicKey, recoverySigningPublicKey: key.signingPublicKey })}
            disabled={!key || !confirmed || state.busy}
            data-testid="backup-recovery-key-submit"
          >
            {state.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
            {replace ? "Use this key" : "Turn backups on"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Restoring. Two shapes in one dialog, because they are the same decision: normally the firewall can
 * open the backup on its own; after a rebuild it cannot, and the owner pastes their recovery key so
 * the page can hand the firewall a key it *can* use. The pasted key is used here and discarded.
 */
export function RestoreDialog({
  open,
  backup,
  archiveKind,
  agentName,
  agentBoxName,
  firewall,
  cli,
  state,
  onClose,
  onSubmit,
}: {
  open: boolean;
  backup: BackupView | null;
  archiveKind: "workspace" | "state" | "gbrain";
  agentName: string;
  /** `vm.name`, for the command line: the firewall resolves `--agent` against it. */
  agentBoxName: string;
  /** The firewall's current backup key, and the fingerprint the page checks a rewrap against. */
  firewall: { publicKey: string; fingerprint: string } | null;
  /** What to tell the owner about the command line, which is the recommended path when a key is needed. */
  cli: RecoverCliView;
  state: Busy;
  onClose: () => void;
  onSubmit: (input: { rewrapped?: string; recoverySigningPublicKey?: string }) => void;
}) {
  const [pasted, setPasted] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [matched, setMatched] = useState<string | null>(null);
  const [signingPublicKey, setSigningPublicKey] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setPasted("");
      setLocalError(null);
      setMatched(null);
      setSigningPublicKey(null);
      setWorking(false);
    }
  }, [open]);

  // Say which key was pasted as soon as it parses, so a wrong one is caught before a restore starts.
  useEffect(() => {
    if (!pasted.trim()) {
      setMatched(null);
      setSigningPublicKey(null);
      setLocalError(null);
      return;
    }
    let cancelled = false;
    void inspectRecoveryKey(pasted).then(
      (k) => {
        if (cancelled) return;
        setMatched(k.fingerprint);
        // Both halves come from this one secret. Sending the public signing half lets a key made
        // before the command line existed drive it, without the owner replacing a good key.
        setSigningPublicKey(k.signingPublicKey);
        setLocalError(null);
      },
      (e: Error) => {
        if (cancelled) return;
        setMatched(null);
        setSigningPublicKey(null);
        setLocalError(e.message);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [pasted]);

  const needsKey = backup?.needsRecoveryKey === true;
  const brain = archiveKind === "gbrain";
  const what = archiveKind === "workspace" ? "files" : brain ? "contents" : "settings and memory";
  const archive = backup?.archives.find((a) => a.kind === archiveKind);
  const expected = backup?.recipients.find((r) => r.recipient === "recovery")?.fingerprint ?? null;
  const wrongKey = needsKey && matched !== null && expected !== null && matched !== expected;

  const submit = async () => {
    setLocalError(null);
    if (!needsKey) {
      onSubmit({});
      return;
    }
    if (!firewall || !backup?.recoveryWrapped) {
      setLocalError("Your firewall hasn’t reported a backup key yet, so there is nothing to give it. Try again in a moment.");
      return;
    }
    setWorking(true);
    try {
      const { wrapped } = await rewrapForFirewall({
        pastedRecoveryKey: pasted,
        wrappedForRecovery: backup.recoveryWrapped,
        firewallPublicKey: firewall.publicKey,
        expectFirewallFingerprint: firewall.fingerprint,
      });
      onSubmit({ rewrapped: wrapped, ...(signingPublicKey ? { recoverySigningPublicKey: signingPublicKey } : {}) });
    } catch (e) {
      setLocalError((e as Error).message);
    } finally {
      setWorking(false);
    }
  };

  const busy = state.busy || working;

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="max-h-[88vh] overflow-y-auto overflow-x-hidden sm:max-w-[640px]" data-testid="backup-dialog-restore">
        <DialogHeader>
          <DialogTitle>{brain ? "Restore the brain?" : <>Restore {agentName}’s {what}?</>}</DialogTitle>
          <DialogDescription>
            {backup ? (
              <>
                Replaces {brain ? "everything in the brain" : <>the agent’s {what}</>} with the backup from{" "}
                <RelativeTime className="text-ink" date={backup.startedAt} />
                {archive ? <> ({formatBytes(archive.plainBytes)})</> : null}. Changes since then are lost.
              </>
            ) : null}
          </DialogDescription>
        </DialogHeader>

        <div className="flex gap-2 rounded-[10px] border border-line bg-bg-2 px-3.5 py-2.5 text-[12.5px] text-ink-2">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            {brain ? (
              <>
                Every page and memory your agents saved is put back as it was. The brain is stopped while it loads,
                which can take minutes for a large one, and connected agents can’t reach it until it is back.
              </>
            ) : (
              <>
                {archiveKind === "workspace" ? "Only the files change." : "Only settings, sessions and memory change."} The agent
                pauses briefly; if it fails, nothing is replaced.
              </>
            )}
          </span>
        </div>

        {needsKey ? (
          <div className="grid gap-3" data-testid="backup-restore-needs-key">
            <div className="flex gap-2 rounded-[10px] border border-ask-border bg-ask-soft px-3.5 py-2.5 text-[12.5px] text-ask-fg">
              <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                Your firewall was rebuilt after this backup, so it can’t open it.
              </span>
            </div>

            {/* The command-line tool restores agents only; a brain comes back through this page. */}
            {brain ? null : <RecoverCliCard cli={cli} backup={backup} archiveKind={archiveKind as "workspace" | "state"} agentName={agentBoxName} mode="agent" />}

            <div className="grid gap-2 rounded-[14px] border border-line p-4" data-testid="backup-restore-web-fallback">
              <h3 className="text-[14px] font-semibold text-ink">Restore from this page instead</h3>
              <WebPathDisclaimer fingerprint={firewall?.fingerprint ?? null} />
              <p className="text-[12.5px] text-ink-2">
                Paste your recovery key. It does not leave your browser.
              </p>
            <div className="grid gap-1.5">
              <Label htmlFor="restore-key">Recovery key</Label>
              <RecoveryKeyField id="restore-key" value={pasted} onChange={setPasted} testId="backup-restore-key-input" />
              <div className="text-[12px] text-ink-2">
                {matched ? (
                  wrongKey ? (
                    <span className="text-block">That is a different key ({matched}). This backup needs {expected}.</span>
                  ) : (
                    <>Recovery key {matched}: this is the one.</>
                  )
                ) : (
                  <>Firewall key: {firewall?.fingerprint ?? "not known yet"}.</>
                )}
              </div>
              </div>
            </div>
          </div>
        ) : null}

        <StatusLine state={{ busy, error: localError ?? state.error, note: working ? "Opening the backup’s key in this page…" : state.note }} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={() => void submit()}
            disabled={busy || !backup || (needsKey && (!pasted.trim() || wrongKey || !!localError))}
            data-testid="backup-restore-submit"
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            Restore
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Putting the whole firewall back from one of its own backups.
 *
 * The same rewrap as `RestoreDialog` — a firewall backup is sealed to the recovery key alone, so
 * the browser always has to make the wrap — with three things the agent one does not need.
 *
 * It says what is about to be replaced, because "your firewall" is an abstraction and the channel
 * tokens, the model keys and the certificate authority are not. It asks for a typed word, because
 * there is no undo. And it shows the fingerprint of the key being replaced next to an instruction
 * to check it against the firewall's serial console — the console is served by the control plane,
 * so a fingerprint read anywhere in this page is only as trustworthy as the control plane is, and
 * the serial console is the one channel it is not in the middle of.
 */
export function FirewallRestoreDialog({
  open,
  backup,
  firewall,
  eligibility,
  cli,
  state,
  onClose,
  onSubmit,
}: {
  open: boolean;
  backup: BackupView | null;
  /** The firewall's CURRENT backup key — the one the restore replaces, and what a rewrap seals to. */
  firewall: { publicKey: string; fingerprint: string } | null;
  eligibility: FirewallRestoreView;
  /** The command line, offered first: it is the path this page is not in the middle of. */
  cli: RecoverCliView;
  state: Busy;
  onClose: () => void;
  onSubmit: (input: { rewrapped: string; typed: string; recoverySigningPublicKey?: string }) => void;
}) {
  const [pasted, setPasted] = useState("");
  const [typed, setTyped] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [matched, setMatched] = useState<string | null>(null);
  const [signingPublicKey, setSigningPublicKey] = useState<string | null>(null);

  useEffect(() => {
    if (open) return;
    setPasted("");
    setTyped("");
    setLocalError(null);
    setMatched(null);
    setSigningPublicKey(null);
    setWorking(false);
  }, [open]);

  useEffect(() => {
    if (!pasted.trim()) {
      setMatched(null);
      setSigningPublicKey(null);
      setLocalError(null);
      return;
    }
    let cancelled = false;
    void inspectRecoveryKey(pasted).then(
      (k) => !cancelled && (setMatched(k.fingerprint), setSigningPublicKey(k.signingPublicKey), setLocalError(null)),
      (e: Error) => !cancelled && (setMatched(null), setSigningPublicKey(null), setLocalError(e.message)),
    );
    return () => {
      cancelled = true;
    };
  }, [pasted]);

  const expected = backup?.recipients.find((r) => r.recipient === "recovery")?.fingerprint ?? null;
  const wrongKey = matched !== null && expected !== null && matched !== expected;
  const confirmed = typed.trim().toLowerCase() === FIREWALL_RESTORE_PHRASE;
  // `matched` (the key parsed) rather than `localError`, which also carries a FAILED ATTEMPT. With
  // `localError` in here, one failure left the button dead until the textarea was edited — the
  // dialog looked broken at exactly the moment somebody wanted to try again.
  const ready = matched !== null && !wrongKey && confirmed;

  const submit = async () => {
    setLocalError(null);
    if (!firewall || !backup?.recoveryWrapped) {
      setLocalError("Your firewall hasn’t reported a backup key yet, so there is nothing to give it. Try again in a moment.");
      return;
    }
    setWorking(true);
    try {
      const { wrapped } = await rewrapForFirewall({
        pastedRecoveryKey: pasted,
        wrappedForRecovery: backup.recoveryWrapped,
        firewallPublicKey: firewall.publicKey,
        expectFirewallFingerprint: firewall.fingerprint,
      });
      onSubmit({ rewrapped: wrapped, typed, ...(signingPublicKey ? { recoverySigningPublicKey: signingPublicKey } : {}) });
    } catch (e) {
      setLocalError((e as Error).message);
    } finally {
      setWorking(false);
    }
  };

  const busy = state.busy || working;

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="max-h-[88vh] overflow-y-auto overflow-x-hidden sm:max-w-[660px]" data-testid="backup-dialog-firewall-restore">
        <DialogHeader>
          <DialogTitle>Put your firewall back?</DialogTitle>
          <DialogDescription>
            {backup ? (
              <>
                Your firewall becomes the one from{" "}
                <RelativeTime className="text-ink" date={backup.startedAt} />: the same channel tokens, model
                keys and certificate authority. Earlier backups open again without the recovery key.
              </>
            ) : null}
          </DialogDescription>
        </DialogHeader>

        <div className="flex gap-2 rounded-[10px] border border-block-border bg-block-soft px-3.5 py-2.5 text-[12.5px] text-block" data-testid="firewall-restore-warning">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            Everything on the current firewall is replaced and it restarts; agents lose outbound access for a minute or two.
            There is no undo.
          </span>
        </div>

        <RecoverCliCard cli={cli} backup={backup} mode="firewall" />

        <div className="grid gap-2 rounded-[14px] border border-line p-4" data-testid="firewall-restore-needs-key">
          <h3 className="text-[14px] font-semibold text-ink">Restore from this page instead</h3>
          <WebPathDisclaimer fingerprint={eligibility.fingerprint ?? firewall?.fingerprint ?? null} />
          <div className="flex gap-2 rounded-[10px] border border-ask-border bg-ask-soft px-3.5 py-2.5 text-[12.5px] text-ask-fg">
            <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              Paste your recovery key. It does not leave your browser.
            </span>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="fw-restore-key">Recovery key</Label>
            <RecoveryKeyField id="fw-restore-key" value={pasted} onChange={setPasted} testId="firewall-restore-key-input" />
            <div className="text-[12px] text-ink-2">
              {matched ? (
                wrongKey ? (
                  <span className="text-block">That is a different key ({matched}). This backup needs {expected}.</span>
                ) : (
                  <>Recovery key {matched}: this is the one.</>
                )
              ) : (
                <>The key you saved when you turned backups on.</>
              )}
            </div>
          </div>
        </div>

        <div className="grid gap-1.5 rounded-[10px] border border-line bg-bg-2 px-3.5 py-3 text-[12.5px] text-ink-2" data-testid="firewall-restore-fingerprint">
          <div>
            Firewall key now:{" "}
            <span className="font-mono text-ink">{eligibility.fingerprint ?? firewall?.fingerprint ?? "not known yet"}</span>.{" "}
            <strong className="text-ink">Check it on your firewall’s serial console</strong> (
            <span className="font-mono">backup key fingerprint:</span> at start-up). Stop if they differ.
          </div>
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="fw-restore-typed">
            Type <strong className="text-ink">{FIREWALL_RESTORE_PHRASE}</strong> to confirm
          </Label>
          <Input
            id="fw-restore-typed"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={FIREWALL_RESTORE_PHRASE}
            autoComplete="off"
            data-testid="firewall-restore-typed"
          />
        </div>

        <StatusLine state={{ busy, error: localError ?? state.error, note: working ? "Opening the backup’s key in this page…" : state.note }} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={() => void submit()}
            disabled={busy || !backup || !ready}
            data-testid="firewall-restore-submit"
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            Put it back
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
