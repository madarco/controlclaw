"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { orpc } from "@/lib/orpc.client";
import {
  GMAIL_WATCH_PATH,
  GMAIL_WATCH_PORT,
  GOOGLE_OIDC_ISSUER,
  HOOK_PORT_MAX,
  HOOK_PORT_MIN,
  type WebhookCheckInput,
} from "../lib/webhooks.schema";

type Agent = { id: string; name: string; hostname: string };

/**
 * Registering a webhook.
 *
 * Two presets rather than a form that can express anything: the point of §2.1 is that the firewall
 * only knows three generic checks, and a console that offered free-form fields would invite
 * someone to build a registration that verifies nothing.
 *
 * The port picker is bounded by §3.4 here, but this is the copy nobody trusts: the firewall
 * refuses a proposal outside the range before a code is minted, and the agent box refuses the
 * delivery itself.
 */
export function RegisterWebhookDialog({
  agents,
  onClose,
  onRegistered,
}: {
  agents: Agent[];
  onClose: () => void;
  onRegistered: (r: { url: string; secret: string | null; changeId: string }) => void;
}) {
  const [preset, setPreset] = useState<"gmail" | "signed">("gmail");
  const [name, setName] = useState("Gmail push");
  const [vmId, setVmId] = useState(agents[0]?.id ?? "");
  const [port, setPort] = useState(GMAIL_WATCH_PORT);
  const [path, setPath] = useState(GMAIL_WATCH_PATH);
  const [topic, setTopic] = useState("");
  const [busy, setBusy] = useState(false);

  const choose = (p: "gmail" | "signed") => {
    setPreset(p);
    if (p === "gmail") {
      setName("Gmail push");
      setPort(GMAIL_WATCH_PORT);
      setPath(GMAIL_WATCH_PATH);
    } else {
      setName("");
      setPath("/");
    }
  };

  const submit = async () => {
    setBusy(true);
    try {
      // The OIDC audience is filled in server-side from the registration's own URL: it is not a
      // field, because a mistyped audience is a check that silently accepts somebody else's token.
      const checks: WebhookCheckInput[] =
        preset === "gmail"
          ? [{ kind: "oidc", issuer: GOOGLE_OIDC_ISSUER, audience: "https://placeholder.invalid/" }]
          : [{ kind: "hmac", header: "x-cc-signature", algo: "sha256", encoding: "hex" }];

      const r = await orpc.webhooks.registerWebhook({
        name: name.trim(),
        targetVmId: vmId,
        targetPort: port,
        targetPath: path.trim(),
        checks,
        maxBodyBytes: 262144,
        perMinute: 60,
        ...(preset === "gmail" && topic.trim() ? { gmailTopic: topic.trim() } : {}),
      });
      onRegistered({ url: r.url, secret: r.secret, changeId: r.changeId });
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
          <DialogTitle>Add an inbound webhook</DialogTitle>
          <DialogDescription>
            Deliveries arrive at your firewall, which checks them before anything reaches the agent.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1">
            <Label>What is sending to it</Label>
            <Select value={preset} onValueChange={(v) => choose(v as "gmail" | "signed")}>
              <SelectTrigger data-testid="hook-preset">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="gmail">Gmail push (Google Pub/Sub)</SelectItem>
                <SelectItem value="signed">Something else, with a signing secret</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-ink-2 text-sm">
              {preset === "gmail"
                ? "Google signs each push with a token for this exact URL. Your firewall checks that signature and that audience."
                : "ControlClaw generates a secret. The other service signs the body with it, and your firewall checks the signature."}
            </p>
          </div>

          {preset === "gmail" && (
            <div className="space-y-1">
              <Label htmlFor="hook-topic">Pub/Sub topic</Label>
              <Input
                id="hook-topic"
                value={topic}
                onChange={(e) => setTopic(e.target.value)}
                placeholder="projects/my-project/topics/gmail"
                className="font-mono text-sm"
                data-testid="hook-topic"
              />
              <p className="text-ink-2 text-xs">
                Your firewall watches the mailbox on this topic and wakes the agent for new mail from people allowed under
                Email in Security rules.
              </p>
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor="hook-name">Name</Label>
            <Input id="hook-name" value={name} onChange={(e) => setName(e.target.value)} data-testid="hook-name" />
          </div>

          <div className="space-y-1">
            <Label>Agent</Label>
            <Select value={vmId} onValueChange={setVmId}>
              <SelectTrigger data-testid="hook-agent">
                <SelectValue placeholder="Pick an agent" />
              </SelectTrigger>
              <SelectContent>
                {agents.map((a) => (
                  <SelectItem key={a.id} value={a.id}>
                    {a.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="hook-port">Port on the agent</Label>
              <Input
                id="hook-port"
                type="number"
                min={HOOK_PORT_MIN}
                max={HOOK_PORT_MAX}
                value={port}
                onChange={(e) => setPort(Number(e.target.value))}
                data-testid="hook-port"
              />
              <p className="text-ink-2 text-xs">
                {HOOK_PORT_MIN}-{HOOK_PORT_MAX} only.
              </p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="hook-path">Path on the agent</Label>
              <Input id="hook-path" value={path} onChange={(e) => setPath(e.target.value)} data-testid="hook-path" />
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={busy || !name.trim() || !vmId} data-testid="hook-submit">
            Add webhook
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
