"use client";

import { AlertTriangle, Check, Copy, Download, Loader2 } from "lucide-react";
import { useState } from "react";
import { downloadRecoveryKey, SAVED_PHRASE, typedSavedPhrase, type NewRecoveryKey } from "@/app/(backups)/lib/recovery-key";
import { Head, Nav } from "./OnboardingParts";

/**
 * The onboarding step that makes the organization's recovery key, before its first agent.
 *
 * Presentational: the wizard owns the key (`useNewRecoveryKey`) and the save call, so `/demo` can
 * show every state without making a key or calling anything. It is the same key, made the same
 * way, as the Backups dialog's; only the styles are onboarding's.
 *
 * Why it is here at all: the first agent's disk, and its firewall's, are encrypted and sealed to
 * this key, so it has to exist before either box is built (docs/plans/disk-encryption.md §7.1).
 */
export function OnboardingRecoveryKeyStep({
  step,
  total,
  recoveryKey,
  failed,
  typed,
  onTypedChange,
  savedFingerprint,
  viaBackups = false,
  busy = false,
  error,
  onBack,
  onContinue,
  continueLabel = "Continue",
}: {
  step: number;
  total: number;
  /** null while the browser is still making it. */
  recoveryKey: NewRecoveryKey | null;
  /** The browser could not make a key at all. */
  failed: string | null;
  typed: string;
  onTypedChange: (v: string) => void;
  /** Set once the organization has a key: the step then says so instead of making another. */
  savedFingerprint?: string | null;
  /**
   * The org already has a firewall (one from before encrypted disks) but no key. The firewall is the
   * authority on the key then, so it is set from Backups, not made here.
   */
  viaBackups?: boolean;
  busy?: boolean;
  error?: string | null;
  onBack?: () => void;
  onContinue: () => void;
  continueLabel?: string;
}) {
  const [copied, setCopied] = useState(false);
  const saved = !!savedFingerprint;
  const canContinue = saved || (!viaBackups && !!recoveryKey && typedSavedPhrase(typed));

  const copy = async () => {
    if (!recoveryKey) return;
    try {
      await navigator.clipboard.writeText(recoveryKey.display);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* the key is on screen; selecting it by hand still works */
    }
  };

  return (
    <div className="ob-content mid" data-testid="onboarding-recovery-step">
      <Head
        step={step}
        total={total}
        title={
          <>
            Save your <span className="serif">recovery key</span>
          </>
        }
        sub="Your agents’ disks and your backups are encrypted. This key opens them. Your browser made it just now. ControlClaw does not have a copy and cannot make you another one."
      />

      <div className="ob-form">
        {!saved && viaBackups ? (
          <div className="ob-rk-warn" data-testid="onboarding-recovery-via-backups">
            <AlertTriangle size={15} />
            <div>
              <strong>Your organization already has a firewall,</strong> so its recovery key is set from Backups, where the firewall
              confirms it. Set it there, then come back to this page.{" "}
              <a className="ob-link" href="/settings/backups">
                Open Backups
              </a>
            </div>
          </div>
        ) : saved ? (
          <div className="ob-rk-saved" data-testid="onboarding-recovery-saved">
            <span className="b-ico">
              <Check size={16} strokeWidth={2.6} />
            </span>
            <div>
              <strong>Your recovery key is saved.</strong> Fingerprint <span className="mono">{savedFingerprint}</span>. Keep your copy: it
              opens your backups after a firewall rebuild.
            </div>
          </div>
        ) : failed ? (
          <div className="ob-rk-warn" role="alert">
            <AlertTriangle size={15} />
            <div>{failed}</div>
          </div>
        ) : !recoveryKey ? (
          <div className="ob-rk-making">
            <Loader2 size={16} style={{ animation: "ob-spin 0.7s linear infinite" }} /> Creating your key…
          </div>
        ) : (
          <>
            <div className="ob-rk-grid">
              <div className="field ob-rk-keycol">
                <label className="label" htmlFor="ob-rk-value">
                  Recovery key
                </label>
                <code id="ob-rk-value" className="ob-rk-key" data-testid="onboarding-recovery-key-value">
                  {recoveryKey.display}
                </code>
                <div className="ob-rk-actions">
                  <button type="button" className="btn btn-outline" onClick={() => void copy()} data-testid="onboarding-recovery-key-copy">
                    {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy"}
                  </button>
                  <button type="button" className="btn btn-outline" onClick={() => downloadRecoveryKey(recoveryKey)} data-testid="onboarding-recovery-key-download">
                    <Download size={14} /> Download key
                  </button>
                </div>
                <span className="field-hint">Fingerprint {recoveryKey.fingerprint}</span>
              </div>

              <div className="ob-rk-facts" data-testid="onboarding-recovery-facts">
                <div>
                  <strong>What it opens</strong>
                  <ul>
                    <li>Your agents’ disks, if all your boxes are down at the same time.</li>
                    <li>Your backups, if your firewall is ever rebuilt.</li>
                  </ul>
                </div>
                <div>
                  <strong>Without it</strong>
                  <p>If you lose it and one of those happens, nobody can open that data. Not you, not ControlClaw.</p>
                </div>
                <div>
                  <strong>Where to keep it</strong>
                  <p>In a password manager, or printed and kept somewhere safe. Not only in this browser.</p>
                </div>
              </div>
            </div>

            <div className="ob-rk-warn">
              <AlertTriangle size={15} />
              <div>
                <strong>We ask once.</strong> You will not see this key again. While everything works, you can replace it in Settings,
                Backups.
              </div>
            </div>

            <div className="field">
              <label className="label" htmlFor="ob-rk-typed">
                Type <strong>{SAVED_PHRASE}</strong> to continue
              </label>
              <input
                id="ob-rk-typed"
                className="input"
                value={typed}
                placeholder={SAVED_PHRASE}
                autoComplete="off"
                onChange={(e) => onTypedChange(e.target.value)}
                data-testid="onboarding-recovery-key-typed"
              />
            </div>
          </>
        )}

        {error ? (
          <p className="ob-rk-error" role="alert" data-testid="onboarding-recovery-error">
            {error}
          </p>
        ) : null}
      </div>
      <Nav onBack={onBack} onNext={onContinue} nextLabel={continueLabel} canNext={canContinue} loading={busy} testId="onboarding-recovery-continue" />
    </div>
  );
}
