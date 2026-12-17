"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CODE_LENGTH, extractCode } from "@/lib/confirm-code";
import { orpc } from "@/lib/orpc.client";

/**
 * The one time the URL and the secret are readable.
 *
 * Neither is stored on this side: the secret went to the firewall inside the command's encrypted
 * half and exists only there, and there is no way to ask for it back. So this dialog says so
 * plainly rather than letting somebody assume they can find it again later.
 *
 * It also collects the confirmation code, because the change is not real until the firewall has
 * it, and a person who has just copied a secret is the person standing in front of the channel
 * the code was sent to.
 */
export function WebhookRevealDialog({
  url,
  secret,
  changeId,
  onClose,
}: {
  url: string;
  secret: string | null;
  changeId: string;
  onClose: () => void;
}) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);

  const confirm = async () => {
    setBusy(true);
    try {
      const r = await orpc.webhooks.confirmWebhookChange({ changeId, code });
      if (r.ok) toast.success("Sent to your firewall. It applies once the code checks out.");
      else toast.error(r.message);
      onClose();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Give these to the other service</DialogTitle>
          <DialogDescription>
            {secret
              ? "You see the secret only once. Only your firewall keeps it, so ControlClaw can’t show it again."
              : "The URL is what the other service posts to."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1">
            <Label>URL</Label>
            <Input readOnly value={url} onFocus={(e) => e.currentTarget.select()} data-testid="reveal-url" />
          </div>
          {secret ? (
            <div className="space-y-1">
              <Label>Signing secret</Label>
              <Input readOnly value={secret} onFocus={(e) => e.currentTarget.select()} data-testid="reveal-secret" />
            </div>
          ) : null}
          <div className="space-y-1">
            <Label htmlFor="hook-code">Confirmation code</Label>
            <Input
              id="hook-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="000 000"
              value={code}
              onChange={(e) => setCode(extractCode(e.target.value))}
              data-testid="hook-code"
            />
            <p className="text-ink-2 text-sm">
              Your firewall sent this over an approved channel. The message says what it confirms. If that doesn’t match
              what you asked for, don’t enter the code.
            </p>
          </div>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Later
          </Button>
          <Button onClick={confirm} disabled={busy || code.length !== CODE_LENGTH} data-testid="hook-confirm">
            Confirm
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
