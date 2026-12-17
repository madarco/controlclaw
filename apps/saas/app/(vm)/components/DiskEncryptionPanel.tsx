"use client";

import { useCallback, useEffect, useState } from "react";
import { HardDrive, Loader2, LockOpen, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { type JsonFileNote } from "@/components/JsonFileDrop";
import { RecoveryKeyInput } from "@/components/RecoveryKeyInput";
import type { DiskStatusView } from "../lib/disk.schema";
import { recoveryKeyPhrase } from "../lib/disk-pairing";

/**
 * "Your disks are encrypted" — the customer's side of encryption at rest
 * (`docs/features/disk-encryption.md`).
 *
 * Three states, and the copy for each is the point of this component:
 *
 *  - **unlocked**: one line. Nothing to do, and a page that nags about a healthy disk is noise.
 *  - **locked**: the box is waiting for one of its neighbours, and will keep waiting. This is not
 *    styled as an error, because it usually resolves without anybody doing anything.
 *  - **none**: this box has a plain disk — it predates the feature, or it is a development box. Said
 *    plainly rather than hidden, because a customer who thinks a box is encrypted and is wrong is
 *    worse off than one who knows.
 *
 * The unlock happens **in this component**, in the browser: the recovery key opens the sealed
 * passphrase and re-seals it to the box's per-boot key, and only that second ciphertext is posted. The
 * recovery key never leaves the page. It can be pasted, or the downloaded key file dropped: the file
 * is read in the page and only its `ccrk1 …` key goes into the paste box, so both unlock the same way. The honest caveat — that we serve this page, so a
 * ControlClaw that had been taken over could serve one that keeps a copy — is on the page itself,
 * with the offline alternative next to it. Hiding that would make this component a lie.
 */

function fmt(iso: string | null): string {
  if (!iso) return "—";
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

export interface DiskEncryptionPanelProps {
  initial: DiskStatusView;
  vmId: string;
  /** Demo pages pass false so nothing calls the RPC. */
  live?: boolean;
  /** Demo pages pass what a dropped key file would have left, so each outcome shows without a drop. */
  initialFile?: { key: string; note: JsonFileNote };
}

export function DiskEncryptionPanel({ initial, vmId, live = true, initialFile }: DiskEncryptionPanelProps) {
  const [view, setView] = useState(initial);
  const [key, setKey] = useState(initialFile?.key ?? "");
  const [busy, setBusy] = useState(false);
  const [fileNote, setFileNote] = useState<JsonFileNote | null>(initialFile?.note ?? null);

  const reload = useCallback(() => {
    if (!live) return;
    void orpc.disk
      .getDiskStatus({ vmId })
      .then(setView)
      .catch((error: Error) => console.error("disk.getDiskStatus failed", error));
  }, [live, vmId]);

  // A locked box opens itself the moment a neighbour comes back, so poll while locked and stop once it
  // is open. Every minute: the box's own retry is the thing doing the work, this only notices.
  useEffect(() => {
    // A pairing disk is paired within minutes, so that is looked at more often.
    if ((view.state !== "locked" && !view.note) || !live) return;
    const t = setInterval(reload, view.note === "pairing" ? 15_000 : 60_000);
    return () => clearInterval(t);
  }, [view.state, view.note, live, reload]);

  const noun = view.role === "openclaw" ? "agent" : "box";

  const unlock = async () => {
    const locked = view.locked;
    if (!locked) {
      toast.error("That box isn’t answering yet. Try again in a moment.");
      return;
    }
    setBusy(true);
    try {
      // Loaded here rather than at the top of the module: it pulls in libsodium, and no other state of
      // this panel needs it.
      const { openSealedPassphrase, parseRecoveryKey, sealedToAnotherKey, sealPassphrase } = await import("@controlclaw/backup-envelope");

      // The key an owner holds is `ccrk1 a7Kd 9fQz …` — prefixed, base64url, grouped for reading.
      // `openSealedPassphrase` wants the raw 32 bytes, so it has to be parsed first; passing the
      // pasted string straight through rejected every real key with "that is not a recovery key",
      // and only the demo (which tells you to paste bare base64) hid it.
      const recoverySecret = parseRecoveryKey(key);

      // Check the box is the box before handing it anything. The per-boot key is signed by the
      // long-lived identity we pinned the first time this box spoke to us.
      const identity = await verifySignature(locked.identityPublicKey, `${locked.bootId}|${locked.unlockPublicKey}`, locked.signature);
      if (identity === "bad") {
        toast.error("That box’s identity didn’t match. Don’t enter your recovery key: contact support instead.");
        return;
      }
      // "unsupported" is an old browser, not an attack. Carry on: the passphrase is sealed to the
      // box's own key either way, so something wearing its address cannot open it — what is lost is
      // the early warning, and refusing would lock those people out of their own disk.

      let passphrase: string;
      try {
        passphrase = await openSealedPassphrase(locked.sealed as never, recoverySecret);
      } catch (error) {
        // The box names the key it sealed to. When that is not the pasted one, say so in place of
        // "wrong key": the usual cause is a recovery key that was replaced after this box was made.
        // Only after the open failed: the name is the box's own word, and a key that opens the
        // passphrase is the right key whatever the box says.
        const another = await sealedToAnotherKey(locked.sealed, recoverySecret);
        if (another) {
          toast.error(`This is not the key this ${noun} was sealed to. It says it was sealed to ${another.sealedTo}, and this key is ${another.key}. Use the recovery key you had when this ${noun} was created.`);
          return;
        }
        throw error;
      }
      const sealed = await sealPassphrase(passphrase, locked.unlockPublicKey);
      if (!live) {
        // The demo page does the real crypto and stops here: there is no box to relay to, and every
        // other panel in this app treats `live={false}` as "touch no RPC".
        toast.success("Opened the sealed passphrase and re-sealed it to this boot’s key.");
        return;
      }
      await orpc.disk.unlockDisk({ vmId, sealed });
      setKey("");
      setFileNote(null);
      toast.success("Opened. Your other boxes will follow within a minute.");
      reload();
    } catch (error) {
      // The two useful failures are "wrong recovery key" and "the box refused it", and both are
      // already worded for a person by the code that raises them.
      toast.error(error instanceof Error ? error.message : "That didn’t work.");
    } finally {
      setBusy(false);
    }
  };

  const keyName = recoveryKeyPhrase(view.recoveryKey, noun);
  const recoverable = view.recoverable ?? view.recoverySealed;
  const sealedTo = <SealedTo view={view} noun={noun} />;

  // An agent whose disk is not known to be paired. Before the plain-disk text: a new agent has
  // said nothing about its disk yet (`state` is still "none"), and one that never did may be locked.
  // Each text is one of two: with a recovery key that could open the disk afterwards, or with
  // nothing that could. They are never both said.
  if (view.note && view.state !== "locked") {
    const software = "Stop and Restart only act on the agent’s software and aren’t affected.";
    const text = {
      pairing: [
        "Encrypted and open. Pairing its disk.",
        recoverable
          ? `A new agent takes a few minutes to give your firewall the key. Until then, after a restart only ${keyName} could open this disk. Hard reboot, Power off and Change size ask you first. ${software}`
          : `A new agent takes a few minutes to give your firewall the key. Until then nothing could open this disk after a restart: no recovery key can open it yet either. Hard reboot, Power off and Change size are refused in its first minutes. ${software} Contact support if this does not change within a few minutes.`,
      ],
      lost: [
        "Encrypted and open. Not paired with your firewall.",
        recoverable
          ? `No other box holds the key to this disk any more, so after a restart only ${keyName} would open it. Hard reboot, Power off and Change size ask you first. ${software} It pairs again by itself when your firewall is running: check the Firewall page.`
          : `No other box holds the key to this disk any more, and no recovery key can open it yet. After a restart, nothing would open it. Do not restart this agent’s server: Hard reboot, Power off and Change size ask for the agent’s name first. ${software} It pairs again by itself when your firewall is running: check the Firewall page.`,
      ],
      silent: [
        "This agent’s disk may be locked.",
        "It has said nothing about its disk since it was created. Most likely its server restarted before the disk was paired with your firewall. No other box can open such a disk. This box didn’t answer whether it is locked, so this page has no place for a recovery key. If its disk is locked, nothing on it is lost while it stays locked. If it is still open, a restart of its server could lose what is on it. Hard reboot, Power off and Change size ask for the agent’s name first. If the agent doesn’t answer either, contact support.",
      ],
    }[view.note];
    return (
      <div className="flex items-start gap-2.5 text-[13px] text-ink-2" data-testid={`disk-note-${view.note}`}>
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-ask-fg" aria-hidden />
        <div className="min-w-0 space-y-1.5">
          <p>
            <strong className="text-ink">{text[0]}</strong> {text[1]}
            {view.note === "lost" ? (
              <>
                {" "}
                <a href="/dashboard/firewall" className="underline underline-offset-2">
                  Firewall page
                </a>
              </>
            ) : null}
          </p>
          {sealedTo}
        </div>
      </div>
    );
  }

  if (view.state === "none") {
    return (
      <div className="flex items-start gap-2.5 text-[13px] text-ink-2">
        <HardDrive className="mt-0.5 size-4 shrink-0" aria-hidden />
        <p>
          This box has a <strong className="text-ink">plain disk</strong>. Encryption is set up when a box is built, so
          boxes made before 26 September 2026 don’t have it, and development boxes never do. Replacing this box gives it
          an encrypted disk.
        </p>
      </div>
    );
  }

  if (view.state === "unlocked") {
    // Nothing to say: no block at all, not a lone icon.
    if (view.recoverySealed && !hasSealedToLine(view)) return null;
    return (
      <div className="flex items-start gap-2.5 text-[13px] text-ink-2">
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-allow-fg" aria-hidden />
        <div className="min-w-0 space-y-1.5">
          {!view.recoverySealed && <p>No recovery key can open it yet. Contact support if this doesn’t change within a few minutes.</p>}
          {sealedTo}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-start gap-2.5 text-[13px]">
        <HardDrive className="mt-0.5 size-4 shrink-0 text-ask-fg" aria-hidden />
        <div className="space-y-1.5">
          <p className="text-ink">
            <strong>{!view.neverPaired ? "Locked. Waiting for another box." : view.recoverySealed ? `Locked. Only ${keyName} opens it.` : "Locked. Nothing here can open it yet."}</strong> Last heard from {fmt(view.lastSeenAt)}.
          </p>
          {view.neverPaired ? (
            <p className="text-ink-2" data-testid="disk-never-paired">
              This box’s server restarted before its disk was paired with your other boxes. None of them holds its key, so it won’t open by itself.{" "}
              {view.recoverySealed
                ? `Open it with ${keyName} below. Nothing on it is lost.`
                : "ControlClaw didn’t receive a passphrase sealed to a recovery key from this box either. Nothing here can open it. Nothing on it is lost while it stays locked: contact support."}
            </p>
          ) : (
            <p className="text-ink-2">
              This box asks every minute, and the first of your other boxes to come up opens it. {view.role === "mitm" ? "Your agents are waiting on this box, so it is the one to open first." : "If your firewall is also locked, open that one first and this box opens by itself."}
            </p>
          )}
        </div>
      </div>

      <div className="space-y-2 rounded-md border border-line p-3">
        <Label htmlFor="recovery-key" className="text-[12px]">
          Open it with {keyName}
        </Label>
        {sealedTo}
        <RecoveryKeyInput
          id="recovery-key"
          testId="disk-recovery-file"
          value={key}
          onChange={setKey}
          note={fileNote}
          onNote={setFileNote}
          afterRead="Now press Open this disk."
        />
        <p className="text-[12px] leading-relaxed text-ink-2">
          Your browser uses your key <strong className="text-ink">on this page</strong> and doesn’t send it to ControlClaw. What
          ControlClaw relays is already encrypted to this box. ControlClaw serves this page, though, so if ControlClaw were taken
          over, it could serve a page that kept a copy. If that matters to you, run{" "}
          <code className="rounded bg-surface-2 px-1 py-0.5 font-mono text-[11.5px]">npx @controlclaw/recover unlock</code>{" "}
          instead: it connects to the box directly, without going through ControlClaw.
        </p>
        {view.identityFingerprint && (
          <p className="text-[12px] text-ink-2">
            This box’s fingerprint is{" "}
            <code className="rounded bg-surface-2 px-1 py-0.5 font-mono text-[11.5px] break-all">{view.identityFingerprint}</code>. It
            should match the one saved with your recovery key.
          </p>
        )}
        <Button onClick={unlock} disabled={busy || key.trim().length === 0 || !view.locked} size="sm">
          {busy ? <Loader2 className="size-3.5 animate-spin" /> : <LockOpen className="size-3.5" />}
          Open this disk
        </Button>
        {!view.locked && (
          <p className="text-[12px] text-ink-2">
            This box isn’t answering yet, so there is nothing to open with. It may still be booting.
          </p>
        )}
        {!view.recoverySealed && (
          <p className="text-[12px] text-ask-fg">
            Nothing has sealed a passphrase for this box to a recovery key yet, so a recovery key can’t open it.
            This box has to be reachable once before that can happen.
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * Which recovery key the box's passphrase is sealed to, as the box reported it, and worded as the
 * box's word: nothing signs that name. Shown only: sealing a box again after the recovery key was
 * replaced is not something this page does.
 */
function hasSealedToLine(view: DiskStatusView): boolean {
  // A box from before the tag names no key: nothing is said about it.
  return view.recoverySealed && (view.recoveryKey === "current" || view.recoveryKey === "other" || !!view.sealedTo);
}

function SealedTo({ view, noun }: { view: DiskStatusView; noun: "agent" | "box" }) {
  if (!hasSealedToLine(view)) return null;
  const tag = view.sealedTo ? <code className="rounded bg-surface-2 px-1 py-0.5 font-mono text-[11.5px] break-all">{view.sealedTo}</code> : null;
  return (
    <p className="text-[12px] text-ink-2" data-testid={`disk-sealed-to-${view.recoveryKey ?? "unknown"}`}>
      {view.recoveryKey === "current" ? (
        <>
          This {noun} says its passphrase is sealed to your current recovery key ({tag}).
        </>
      ) : view.recoveryKey === "other" ? (
        <>
          This {noun} says its passphrase is sealed to a recovery key ({tag}) that is <strong className="text-ink">not the one you have now</strong>. Only the recovery key you had when this {noun} was
          created opens it.
        </>
      ) : (
        <>
          This {noun} says its passphrase is sealed to the recovery key {tag}. Your organization has no recovery key on record to compare it with.
        </>
      )}
    </p>
  );
}

/**
 * Verify an Ed25519 signature with WebCrypto, given an SPKI PEM.
 *
 * Three outcomes, not two, and the difference matters: a signature that does not check out is an
 * attack, while a browser with no Ed25519 in WebCrypto simply cannot tell. Collapsing them — an
 * earlier version returned true on any exception — meant a malformed key or signature, which is
 * exactly what something impersonating a box would send, silently passed the check.
 */
async function verifySignature(spkiPem: string, message: string, signatureB64: string): Promise<"ok" | "bad" | "unsupported"> {
  if (!(await ed25519Supported())) return "unsupported";
  try {
    const der = Uint8Array.from(atob(spkiPem.replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey("spki", der as unknown as ArrayBuffer, { name: "Ed25519" }, false, ["verify"]);
    const sig = Uint8Array.from(atob(signatureB64), (c) => c.charCodeAt(0));
    const ok = await crypto.subtle.verify({ name: "Ed25519" }, key, sig as unknown as ArrayBuffer, new TextEncoder().encode(message) as unknown as ArrayBuffer);
    return ok ? "ok" : "bad";
  } catch {
    // Ed25519 works here, so this is a key or a signature we cannot make sense of. That is "bad".
    return "bad";
  }
}

let ed25519Probe: Promise<boolean> | null = null;
/** Probed once with a key we generate ourselves, so the answer is about the browser and nothing else. */
function ed25519Supported(): Promise<boolean> {
  ed25519Probe ??= crypto.subtle
    .generateKey({ name: "Ed25519" }, false, ["sign", "verify"])
    .then(() => true)
    .catch(() => false);
  return ed25519Probe;
}
