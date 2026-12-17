"use client";

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { CodeField } from "@/app/(dashboard)/components/console-ui";
import { BackupCodesPanel } from "./BackupCodesPanel";

/**
 * Setting up an authenticator app, in three steps that cannot be skipped: password (only for
 * accounts that have one), scan-and-verify, then the backup codes.
 *
 * The code is verified *before* two-factor counts as on. A secret that was mistyped, or a phone
 * whose clock has drifted, is then a failed step instead of an account nobody can sign in to —
 * which is the failure mode that makes people avoid turning two-factor on at all.
 */

export type EnrollStep = "password" | "scan" | "codes";

export function TwoFactorEnrollDialog({
  open,
  onOpenChange,
  needsPassword,
  onStart,
  onVerify,
  onFinished,
  onDismissed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** True when this account has a password and so must re-enter it first. */
  needsPassword: boolean;
  /** Asks Better Auth to mint the secret. Returns the URI and the codes it generated with it. */
  onStart: (password: string | undefined) => Promise<{ totpURI: string; backupCodes: string[] }>;
  /** Checks a code from the app; only after this does two-factor actually count as on. */
  onVerify: (code: string) => Promise<void>;
  onFinished: () => void;
  /** Closed after two-factor was already on, without reading the backup codes. */
  onDismissed?: () => void;
}) {
  const [step, setStep] = useState<EnrollStep>(needsPassword ? "password" : "scan");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [totpURI, setTotpURI] = useState<string | null>(null);
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Reset whenever the dialog is reopened, so a cancelled attempt does not leave a stale QR code
  // or a half-typed password behind.
  useEffect(() => {
    if (!open) return;
    setStep(needsPassword ? "password" : "scan");
    setPassword("");
    setCode("");
    setTotpURI(null);
    setBackupCodes([]);
    setError(null);
    setBusy(false);
  }, [open, needsPassword]);

  // An account with no password goes straight to the secret, so start fetching it on open.
  useEffect(() => {
    if (open && !needsPassword && step === "scan" && !totpURI && !busy) void start(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, needsPassword, step, totpURI]);

  async function start(withPassword: string | undefined) {
    setBusy(true);
    setError(null);
    try {
      const result = await onStart(withPassword);
      setTotpURI(result.totpURI);
      setBackupCodes(result.backupCodes ?? []);
      setStep("scan");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t start setup");
      setStep(needsPassword ? "password" : "scan");
    } finally {
      setBusy(false);
    }
  }

  async function verify() {
    setBusy(true);
    setError(null);
    try {
      await onVerify(code.replace(/\s+/g, ""));
      setStep("codes");
    } catch (e) {
      setError(e instanceof Error ? e.message : "That code did not match. Try the next one your app shows.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // Escape or a click outside, on the step *after* the code was accepted: two-factor is on
        // whether or not they read the codes, so the page has to be told.
        if (!next && step === "codes") onDismissed?.();
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-lg" data-testid="two-factor-enroll">
        <DialogHeader>
          <DialogTitle>
            {step === "codes" ? "Save your backup codes" : "Set up an authenticator app"}
          </DialogTitle>
          <DialogDescription>
            {step === "password"
              ? "Confirm your password to start."
              : step === "scan"
                ? "Scan this with your authenticator app, then type the code it shows."
                : "If you lose your phone, these codes are the only way to sign in."}
          </DialogDescription>
        </DialogHeader>

        {step === "password" ? (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void start(password);
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="tfa-password">Password</Label>
              <Input
                id="tfa-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                data-testid="two-factor-password"
              />
            </div>
            {error ? <p className="text-[13px] text-block">{error}</p> : null}
            <DialogFooter>
              <Button type="submit" disabled={busy || password.length === 0}>
                {busy ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
                Continue
              </Button>
            </DialogFooter>
          </form>
        ) : null}

        {step === "scan" ? (
          <div className="space-y-4">
            {totpURI ? (
              <>
                <TotpQr uri={totpURI} />
                <div className="space-y-1.5">
                  <Label>Or enter this key by hand</Label>
                  <CodeField text={secretFromUri(totpURI) ?? totpURI} data-testid="two-factor-manual-key" />
                </div>
                <form
                  className="space-y-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void verify();
                  }}
                >
                  <div className="space-y-1.5">
                    <Label htmlFor="tfa-code">Code from the app</Label>
                    <Input
                      id="tfa-code"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      placeholder="123456"
                      value={code}
                      onChange={(e) => setCode(e.target.value)}
                      data-testid="two-factor-code"
                    />
                  </div>
                  {error ? <p className="text-[13px] text-block">{error}</p> : null}
                  <DialogFooter>
                    <Button type="submit" disabled={busy || code.replace(/\s+/g, "").length !== 6}>
                      {busy ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
                      Verify and turn on
                    </Button>
                  </DialogFooter>
                </form>
              </>
            ) : (
              <div className="flex items-center gap-2 py-8 text-[13.5px] text-ink-2">
                <Loader2 className="h-4 w-4 animate-spin" />
                {error ?? "Preparing your setup key…"}
              </div>
            )}
          </div>
        ) : null}

        {step === "codes" ? (
          <BackupCodesPanel
            codes={backupCodes}
            onDone={() => {
              onOpenChange(false);
              onFinished();
            }}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The QR itself, drawn in the browser. Rendering it here rather than pointing an `<img>` at a
 * chart service is the whole point: the URI contains the TOTP secret, and handing that to a third
 * party would give away the second factor at the moment it is created.
 */
function TotpQr({ uri }: { uri: string }) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(uri, { margin: 1, width: 220, errorCorrectionLevel: "M" })
      .then((url) => {
        if (!cancelled) setDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [uri]);

  if (failed) {
    // Not fatal: the manual key below does the same job.
    return <p className="text-[13px] text-ink-2">Couldn’t draw the QR code. Use the key below instead.</p>;
  }

  return (
    <div className="flex justify-center">
      {dataUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={dataUrl}
          alt="QR code for your authenticator app"
          width={220}
          height={220}
          className="rounded-[10px] border border-line bg-white p-2"
          data-testid="two-factor-qr"
        />
      ) : (
        <div className="h-[220px] w-[220px] animate-pulse rounded-[10px] border border-line bg-bg" />
      )}
    </div>
  );
}

/**
 * The `secret` parameter out of an `otpauth://` URI, for the people who type it in by hand because
 * they keep their authenticator on the same device they are reading this on.
 */
export function secretFromUri(uri: string): string | null {
  try {
    return new URL(uri).searchParams.get("secret");
  } catch {
    return null;
  }
}
