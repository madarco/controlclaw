"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "@/lib/orpc.client";

/**
 * Settings → Security: "Change password" (with the current one) or "Set a password" (an account
 * with none). A current code too when the account has two-factor on, as for the other changes on
 * the page. The server checks all of it (`(iam)/lib/password.rpc.ts`).
 */
export function PasswordDialog({
  open,
  onOpenChange,
  hasPassword,
  twoFactorEnabled,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hasPassword: boolean;
  twoFactorEnabled: boolean;
  onDone: () => void;
}) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function reset() {
    setCurrent("");
    setNext("");
    setAgain("");
    setCode("");
    setError(null);
  }

  const cleanCode = code.replace(/\s+/g, "");
  const ready =
    next.length >= 8 && again.length > 0 && (!hasPassword || current.length > 0) && (!twoFactorEnabled || cleanCode.length === 6);

  async function submit() {
    if (next !== again) return setError("The two new passwords don’t match.");
    if (next.length > 128) return setError("Use at most 128 characters.");
    setBusy(true);
    setError(null);
    try {
      const withCode = twoFactorEnabled ? { code: cleanCode } : {};
      if (hasPassword) await orpc.password.change({ currentPassword: current, newPassword: next, ...withCode });
      else await orpc.password.set({ newPassword: next, ...withCode });
      onOpenChange(false);
      reset();
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save the password. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        onOpenChange(value);
        if (!value) reset();
      }}
    >
      <DialogContent data-testid="password-dialog">
        <DialogHeader>
          <DialogTitle>{hasPassword ? "Change password" : "Set a password"}</DialogTitle>
          <DialogDescription>
            {hasPassword
              ? "Your other devices are signed out. This one stays signed in."
              : "Then you can sign in with your email and this password, as well as with a link."}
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
              <Label htmlFor="password-current">Current password</Label>
              <Input
                id="password-current"
                type="password"
                autoComplete="current-password"
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
                data-testid="password-current"
              />
            </div>
          ) : null}
          <div className="space-y-1.5">
            <Label htmlFor="password-new">New password</Label>
            <Input
              id="password-new"
              type="password"
              autoComplete="new-password"
              placeholder="At least 8 characters"
              value={next}
              onChange={(e) => setNext(e.target.value)}
              data-testid="password-new"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="password-again">The same password again</Label>
            <Input
              id="password-again"
              type="password"
              autoComplete="new-password"
              value={again}
              onChange={(e) => setAgain(e.target.value)}
              data-testid="password-again"
            />
          </div>
          {twoFactorEnabled ? (
            <div className="space-y-1.5">
              <Label htmlFor="password-code">Code from your authenticator app</Label>
              <Input
                id="password-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="123456"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                data-testid="password-code"
              />
            </div>
          ) : null}
          {error ? (
            <p className="text-[13px] text-block" data-testid="password-error">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="submit" disabled={busy || !ready} data-testid="password-save">
              {busy ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
              {hasPassword ? "Change password" : "Set password"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
