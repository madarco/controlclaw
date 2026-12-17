"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Fingerprint, KeyRound, Loader2, LockKeyhole, ShieldCheck, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { AlertCard, Badge, Card, EmptyState, Hint, Sec } from "@/app/(dashboard)/components/console-ui";
import { authClient } from "@/lib/auth.client";
import { TWO_FACTOR_CODE_HEADER } from "@/lib/auth.two-factor.shared";
import { orpc } from "@/lib/orpc.client";
import { passkeyLabel } from "../lib/passkey-label";
import { twoFactorErrorMessage } from "../lib/two-factor-message";
import type { SecurityOverview } from "../lib/two-factor.schema";
import { BackupCodesPanel } from "./BackupCodesPanel";
import { TwoFactorEnrollDialog } from "./TwoFactorEnrollDialog";
import { PasswordDialog } from "./PasswordDialog";
import { ConfirmAddressNotice } from "./ConfirmAddressNotice";

/**
 * Settings → Security: this account's second factor, its passkeys, and (for an owner) whether the
 * whole organization has to have one.
 *
 * Everything that touches the secret goes straight from this component to Better Auth's own
 * endpoints; our server only ever learns that something changed, so it can write the activity row
 * and send the notification. See `(iam)/lib/two-factor.rpc.ts`.
 */
export function SecuritySettings({
  overview,
  setupRequired = false,
  unconfirmedEmail = null,
}: {
  overview: SecurityOverview;
  /** This account's address when it was never confirmed: the page offers the confirmation link. */
  unconfirmedEmail?: string | null;
  /** True when the organization's requirement sent the user here instead of where they were going. */
  setupRequired?: boolean;
}) {
  const router = useRouter();
  const [enrolling, setEnrolling] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [freshCodes, setFreshCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);

  const { twoFactorEnabled, hasPassword, backupCodes, passkeys, organization } = overview;

  const refresh = () => router.refresh();

  /**
   * Ask for a current code before a credential change. A prompt rather than a dialog: it is one
   * six-digit field in front of a browser ceremony that itself opens a modal, and stacking two of
   * our own dialogs around the platform's would read worse than this does.
   */
  async function askForCode(title: string): Promise<string | null> {
    const entered = window.prompt(`${title}: enter the code from your authenticator app.`);
    const code = entered?.replace(/\s+/g, "") ?? "";
    if (!/^\d{6}$/.test(code)) {
      if (entered !== null) toast.error("That isn’t a six-digit code.");
      return null;
    }
    return code;
  }

  return (
    <ConsolePage data-testid="security-settings">
      <PageHead
        title="Security"
        sub="Your password, a second sign-in step so a stolen password or access to your inbox isn’t enough on its own, and passkeys."
      />

      {unconfirmedEmail ? <ConfirmAddressNotice email={unconfirmedEmail} /> : null}

      {setupRequired && !twoFactorEnabled ? (
        <AlertCard
          icon={ShieldCheck}
          title="Your organization requires a second step"
          data-testid="setup-required-banner"
        >
          Set up an authenticator app below, then carry on where you were going.
        </AlertCard>
      ) : null}

      <Sec
        icon={LockKeyhole}
        title="Password"
        sub="Sign in with your email and a password, as well as with a link."
        right={hasPassword ? <Badge tone="allow" data-testid="password-status">Set</Badge> : <Badge data-testid="password-status">None</Badge>}
      >
        <Card>
          <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
            <p className="max-w-[60ch] text-[13.5px] text-ink-2">
              {hasPassword
                ? "Forgot it? Sign out and use “Forgot password?” on the sign-in page."
                : "This account has no password. You sign in with a link, a passkey, Google or GitHub."}
            </p>
            <Button variant="outline" onClick={() => setPasswordOpen(true)} data-testid={hasPassword ? "password-change" : "password-set"}>
              {hasPassword ? "Change password" : "Set a password"}
            </Button>
          </div>
        </Card>
      </Sec>

      <Sec
        icon={ShieldCheck}
        title="Two-step sign-in"
        sub="An authenticator app gives a new six-digit code every 30 seconds. You will be asked for one every time you sign in."
        right={
          twoFactorEnabled ? (
            <Badge tone="allow" data-testid="two-factor-status">
              On
            </Badge>
          ) : (
            <Badge data-testid="two-factor-status">Off</Badge>
          )
        }
      >
        <Card>
          <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
            <p className="max-w-[60ch] text-[13.5px] text-ink-2">
              {twoFactorEnabled
                ? "Your authenticator app is set up. Signing in asks for your email or password, then a code."
                : "Nobody is asked for a second step yet. Anyone who learns your password, or can read your email, can sign in as you."}
            </p>
            {twoFactorEnabled ? (
              <Button variant="outline" onClick={() => setDisabling(true)} data-testid="two-factor-disable">
                Turn off
              </Button>
            ) : (
              <Button onClick={() => setEnrolling(true)} data-testid="two-factor-enable">
                Set up authenticator app
              </Button>
            )}
          </div>
        </Card>
      </Sec>

      {twoFactorEnabled ? (
        <Sec
          icon={KeyRound}
          title="Backup codes"
          sub="One-time codes for when your phone is lost. Each one works once."
        >
          <Card>
            <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-[13.5px] text-ink-2" data-testid="backup-codes-remaining">
                {backupCodes.state === "none"
                  ? "No backup codes on this account."
                  : backupCodes.state === "unreadable"
                    ? "ControlClaw can’t count your backup codes. If you aren’t sure you still have them, generate a new set."
                    : backupCodes.remaining === 0
                      ? "Every backup code has been used. Generate a new set now. Without them, a lost phone means asking ControlClaw support to reset your account."
                      : `${backupCodes.remaining} unused ${backupCodes.remaining === 1 ? "code" : "codes"} left.`}
              </p>
              <Button
                variant="outline"
                onClick={() => setRegenerating(true)}
                data-testid="backup-codes-regenerate"
              >
                Generate new codes
              </Button>
            </div>
            {backupCodes.state === "counted" && backupCodes.remaining <= 2 ? (
              <div className="border-t border-line p-4">
                <Hint>Generating a new set replaces every old code, including any you haven’t used.</Hint>
              </div>
            ) : null}
          </Card>
        </Sec>
      ) : null}

      <Sec
        icon={Fingerprint}
        title="Passkeys"
        sub="Your fingerprint, face or a hardware key. A passkey signs you in on its own: it counts as both steps."
        right={
          <Button variant="outline" size="sm" onClick={() => void addPasskey()} disabled={busy} data-testid="passkey-add">
            {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
            Add a passkey
          </Button>
        }
      >
        <Card data-testid="passkey-list">
          {passkeys.length === 0 ? (
            <EmptyState icon={Fingerprint} title="No passkeys yet">
              Add one and you can sign in with a touch, on this device, without a code.
            </EmptyState>
          ) : (
            <ul className="divide-y divide-line">
              {passkeys.map((key) => (
                <li key={key.id} className="flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <div className="truncate text-[14px] font-medium text-ink">
                      {key.name?.trim() || passkeyLabel(key.aaguid)}
                    </div>
                    <div className="text-[12.5px] text-ink-2">
                      Added {new Date(key.createdAt).toLocaleDateString()}
                      {key.backedUp ? " · synced across your devices" : " · on this device only"}
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void renamePasskey(key.id, key.name)}
                      disabled={busy}
                    >
                      Rename
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void removePasskey(key.id)}
                      disabled={busy}
                      data-testid="passkey-remove"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span className="sr-only">Remove</span>
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </Sec>

      <OrganizationRequirement overview={overview} onChanged={refresh} />

      <TwoFactorEnrollDialog
        open={enrolling}
        onOpenChange={setEnrolling}
        needsPassword={hasPassword}
        onStart={async (password) => {
          const { data, error } = await authClient.twoFactor.enable(
            password ? { password } : ({} as { password: string }),
          );
          if (error) throw new Error(error.message || "Couldn’t start setup");
          // The response is a union: the OTP-over-email method returns no secret. We never
          // configure `sendOTP`, so that branch is unreachable — say so rather than assert.
          if (!data || data.method !== "totp") {
            throw new Error("This account is set up for a method that has no authenticator secret.");
          }
          return { totpURI: data.totpURI, backupCodes: data.backupCodes ?? [] };
        }}
        onVerify={async (code) => {
          const { error } = await authClient.twoFactor.verifyTotp({ code });
          if (error) throw new Error(twoFactorErrorMessage(error, "enroll"));
          /**
           * Record it here, not when the codes are dismissed. Two-factor is already on server-side
           * by this line; hanging the activity row and the "two-factor is on" email off the "I have
           * saved these codes" button meant that pressing Escape on the backup-codes step turned it
           * on with no record and no notification — and that email is how somebody learns of a
           * change they did not make.
           */
          await orpc.twoFactor.recordChange({ change: "enabled" }).catch(() => {});
        }}
        onFinished={() => {
          toast.success("Two-step sign-in is on");
          refresh();
        }}
        onDismissed={() => {
          // Closed without reading the codes. It is still on, so the page must not keep saying Off.
          refresh();
        }}
      />

      <PasswordDialog
        open={passwordOpen}
        onOpenChange={setPasswordOpen}
        hasPassword={hasPassword}
        twoFactorEnabled={twoFactorEnabled}
        onDone={() => {
          toast.success(hasPassword ? "Password changed. Other devices were signed out." : "Password set");
          refresh();
        }}
      />

      <DisableDialog
        open={disabling}
        onOpenChange={setDisabling}
        hasPassword={hasPassword}
        onDone={() => {
          toast.success("Two-step sign-in is off");
          refresh();
        }}
      />

      <RegenerateDialog
        open={regenerating}
        onOpenChange={setRegenerating}
        hasPassword={hasPassword}
        codes={freshCodes}
        setCodes={setFreshCodes}
        onDone={refresh}
      />
    </ConsolePage>
  );

  /**
   * Adding a passkey is enrolling a second factor, so an account that already has an authenticator
   * app has to produce a code first — otherwise a stolen session could register a credential of its
   * own and keep access for ever. The check is on the server (`lib/auth.two-factor.ts`); the code
   * rides along in a header because the credential itself can only be made in the browser.
   */
  async function addPasskey() {
    const code = twoFactorEnabled ? await askForCode("Add a passkey") : null;
    if (twoFactorEnabled && !code) return;

    setBusy(true);
    try {
      const result = await authClient.passkey.addPasskey({
        fetchOptions: code ? { headers: { [TWO_FACTOR_CODE_HEADER]: code } } : undefined,
      });
      if (result?.error) throw new Error(result.error.message || "Couldn’t add the passkey");
      toast.success("Passkey added");
      refresh();
    } catch (error) {
      // A user who dismisses the browser's own prompt lands here; that is a cancel, not a failure.
      const message = error instanceof Error ? error.message : "Couldn’t add the passkey";
      if (!/abort|cancel|NotAllowed/i.test(message)) toast.error(message);
    } finally {
      setBusy(false);
    }
  }

  async function renamePasskey(id: string, current: string | null) {
    const name = window.prompt("Name this passkey", current ?? "");
    if (name === null) return;
    setBusy(true);
    try {
      const { error } = await authClient.passkey.updatePasskey({ id, name: name.trim() });
      if (error) throw new Error(error.message || "Couldn’t rename the passkey");
      refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Couldn’t rename the passkey");
    } finally {
      setBusy(false);
    }
  }

  async function removePasskey(id: string) {
    // Taking a factor away is as much a change as adding one, and it is what somebody who had
    // stolen a session would do to the real owner's way back in.
    const code = twoFactorEnabled ? await askForCode("Remove a passkey") : null;
    if (twoFactorEnabled && !code) return;

    setBusy(true);
    try {
      const { error } = await authClient.passkey.deletePasskey({
        id,
        fetchOptions: code ? { headers: { [TWO_FACTOR_CODE_HEADER]: code } } : undefined,
      });
      if (error) throw new Error(error.message || "Couldn’t remove the passkey");
      toast.success("Passkey removed");
      refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Couldn’t remove the passkey");
    } finally {
      setBusy(false);
    }
  }
}

/**
 * Turning two-factor off. A current code is required as well as the password, so a stolen session
 * on its own cannot undo the protection that session was supposed to be protected by.
 */
function DisableDialog({
  open,
  onOpenChange,
  hasPassword,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hasPassword: boolean;
  onDone: () => void;
}) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      /**
       * One server-side call, not "check the code here then ask Better Auth to switch it off".
       * The endpoint that switches it off is refused to the browser (`guardTwoFactorChanges`), so
       * the code really is checked before anything changes — a dialog that asks for a code is not
       * a control if the thing behind it does not verify one.
       */
      await orpc.twoFactor.disable({
        code: code.replace(/\s+/g, ""),
        ...(hasPassword ? { password } : {}),
      });
      onOpenChange(false);
      setPassword("");
      setCode("");
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t turn off two-step sign-in");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="two-factor-disable-dialog">
        <DialogHeader>
          <DialogTitle>Turn off two-step sign-in?</DialogTitle>
          <DialogDescription>
            Your account goes back to a password or a magic link on its own. Enter a current code to confirm it is you.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          {hasPassword ? (
            <div className="space-y-1.5">
              <Label htmlFor="disable-password">Password</Label>
              <Input
                id="disable-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
          ) : null}
          <div className="space-y-1.5">
            <Label htmlFor="disable-code">Code from your authenticator app</Label>
            <Input
              id="disable-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="123456"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              data-testid="two-factor-disable-code"
            />
          </div>
          {error ? <p className="text-[13px] text-block">{error}</p> : null}
          <DialogFooter>
            <Button
              type="submit"
              variant="destructive"
              disabled={busy || code.replace(/\s+/g, "").length !== 6 || (hasPassword && password.length === 0)}
              data-testid="two-factor-disable-confirm"
            >
              {busy ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
              Turn off
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Replacing the backup codes, and showing the new set once. */
function RegenerateDialog({
  open,
  onOpenChange,
  hasPassword,
  codes,
  setCodes,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hasPassword: boolean;
  codes: string[] | null;
  setCodes: (codes: string[] | null) => void;
  onDone: () => void;
}) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function generate() {
    setBusy(true);
    setError(null);
    try {
      // Server-side, and behind a current code: a fresh set of backup codes is itself a working
      // second factor, so handing one out on a session cookie alone would be a way past the check.
      const { backupCodes } = await orpc.twoFactor.regenerateBackupCodes({
        code: code.replace(/\s+/g, ""),
        ...(hasPassword ? { password } : {}),
      });
      setCodes(backupCodes);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t generate new codes");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) {
          setCodes(null);
          setPassword("");
          setCode("");
          setError(null);
        }
      }}
    >
      <DialogContent data-testid="backup-codes-dialog">
        <DialogHeader>
          <DialogTitle>{codes ? "Your new backup codes" : "Generate new backup codes"}</DialogTitle>
          <DialogDescription>
            {codes
              ? "Save these. The old set stopped working the moment these were made."
              : "Every code you have now stops working straight away. Enter a current code to confirm it is you."}
          </DialogDescription>
        </DialogHeader>

        {codes ? (
          <BackupCodesPanel
            codes={codes}
            doneLabel="Done"
            onDone={() => {
              onOpenChange(false);
              setCodes(null);
              onDone();
            }}
          />
        ) : (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void generate();
            }}
          >
            {hasPassword ? (
              <div className="space-y-1.5">
                <Label htmlFor="regen-password">Password</Label>
                <Input
                  id="regen-password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="regen-code">Code from your authenticator app</Label>
              <Input
                id="regen-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="123456"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                data-testid="backup-codes-regenerate-code"
              />
            </div>
            {error ? <p className="text-[13px] text-block">{error}</p> : null}
            <DialogFooter>
              <Button
                type="submit"
                disabled={busy || code.replace(/\s+/g, "").length !== 6 || (hasPassword && password.length === 0)}
              >
                {busy ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
                Generate
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The organization-wide requirement, and who in the organization already has a second factor.
 *
 * Everyone can read the list — knowing that half the people who can reach your agents have no
 * second factor is not privileged information within a team — but only an owner can flip the
 * switch.
 */
function OrganizationRequirement({
  overview,
  onChanged,
}: {
  overview: SecurityOverview;
  onChanged: () => void;
}) {
  const { organization, twoFactorEnabled } = overview;
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const withoutIt = organization.members.filter((m) => !m.hasSecondFactor).length;

  async function apply(required: boolean) {
    setPending(true);
    try {
      await orpc.twoFactor.setRequirement({ required });
      toast.success(required ? "Two-step sign-in is now required" : "The requirement is off");
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Couldn’t change the requirement. Try again.");
    } finally {
      setPending(false);
      setConfirming(false);
    }
  }

  return (
    <Sec
      icon={ShieldCheck}
      title="Require it across the organization"
      sub="Everyone here has to set up a second step before they can use the console."
    >
      <Card>
        <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="max-w-[60ch] space-y-1">
            <p className="text-[13.5px] text-ink-2">
              {organization.requireTwoFactor
                ? "Required. Anyone without it is sent to set it up before they can go anywhere else."
                : "Not required. Each person can turn it on for their own account."}
            </p>
            {!organization.canManageRequirement ? (
              <p className="text-[12.5px] text-ink-2">Only an owner can change this.</p>
            ) : !twoFactorEnabled && !organization.requireTwoFactor ? (
              <p className="text-[12.5px] text-ink-2" data-testid="requirement-blocked">
                Set it up for your own account first. Otherwise turning this on would lock you out.
              </p>
            ) : null}
          </div>
          <Switch
            checked={organization.requireTwoFactor}
            disabled={!organization.canManageRequirement || pending || (!twoFactorEnabled && !organization.requireTwoFactor)}
            onCheckedChange={(next) => {
              if (next && withoutIt > 0) setConfirming(true);
              else void apply(next);
            }}
            aria-label="Require two-step sign-in for everyone"
            data-testid="require-two-factor"
          />
        </div>

        <div className="border-t border-line">
          <ul className="divide-y divide-line" data-testid="member-two-factor-list">
            {organization.members.map((m) => (
              <li key={m.userId} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <div className="truncate text-[13.5px] text-ink">{m.name?.trim() || m.email}</div>
                  <div className="truncate text-[12.5px] text-ink-2">
                    {m.email} · {m.role}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {m.passkeyCount > 0 ? (
                    <span className="text-[12px] text-ink-2">
                      {m.passkeyCount} {m.passkeyCount === 1 ? "passkey" : "passkeys"}
                    </span>
                  ) : null}
                  <Badge tone={m.hasSecondFactor ? "allow" : "neutral"}>{m.hasSecondFactor ? "On" : "Off"}</Badge>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </Card>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {withoutIt} {withoutIt === 1 ? "person has" : "people have"} no second step yet
            </AlertDialogTitle>
            <AlertDialogDescription>
              They keep their accounts, but the next time they open the console they are sent to set up an
              authenticator app and can’t go anywhere else until they have. Nobody is signed out.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void apply(true)} data-testid="require-two-factor-confirm">
              Require it
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Sec>
  );
}
