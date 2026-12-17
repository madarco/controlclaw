"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Plus, Trash2, Webhook } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { CopyButton } from "@/components/ui/copy-button";
import {
  Badge,
  Card,
  Hint,
  Sec,
  ServiceRow,
  StatusLine,
} from "@/app/(dashboard)/components/console-ui";
import { orpc } from "@/lib/orpc.client";
import { CONTAINER_SENT_VIA } from "@controlclaw/console-ui/lib/container-code";
import type { ListWebhooksOutput, WebhookView } from "../lib/webhooks.schema";
import { RegisterWebhookDialog } from "./RegisterWebhookDialog";
import { WebhookRevealDialog } from "./WebhookRevealDialog";

/**
 * Inbound webhooks, on the Internet access page (docs/plans/webhooks.md §5.4).
 *
 * It lives here rather than on its own page because every piece of state behind it is the
 * firewall's: the registration, the checks and the secret are on that box, and the URL is that
 * box's hostname. The section heading is this component's rather than the page's, because the
 * one action in it — Add webhook — opens a dialog only this component knows about.
 */
export function WebhooksCard({ canManage }: { canManage: boolean }) {
  const [data, setData] = useState<ListWebhooksOutput | null>(null);
  const [adding, setAdding] = useState(false);
  const [reveal, setReveal] = useState<{ url: string; secret: string | null; changeId: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await orpc.webhooks.listWebhooks());
    } catch {
      // A page that cannot list webhooks still shows the rest of the firewall; the empty state says so.
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (!data) return null;

  const noFirewall = data.firewallHostname === null;

  return (
    <Sec
      id="webhooks"
      icon={Webhook}
      title="Incoming webhooks"
      sub="Let outside services send to an agent. Every request is verified by the firewall"
      data-testid="egress-webhooks"
      right={
        canManage && !noFirewall ? (
          <Button variant="brand" size="sm" onClick={() => setAdding(true)} data-testid="add-webhook">
            <Plus className="h-3.5 w-3.5" /> Add webhook
          </Button>
        ) : null
      }
    >
      {noFirewall ? (
        <StatusLine>
          This organization has no firewall yet, and webhooks arrive there. Create an agent:
          the firewall comes with it.
        </StatusLine>
      ) : data.hooks.length === 0 ? (
        <StatusLine>No webhooks yet.</StatusLine>
      ) : (
        <Card>
          {data.hooks.map((h) => (
            <WebhookRow key={h.id} hook={h} canManage={canManage} onChanged={load} />
          ))}
        </Card>
      )}

      {data.change ? (
        <StatusLine
          tone="warn"
          data-testid="webhook-change"
          right={
            /* One change at a time is a real constraint, so there has to be a way out of it. A
               proposal queued while the firewall was down would otherwise block every later
               change for the whole organization with nothing to click. */
            canManage ? (
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  try {
                    await orpc.webhooks.cancelWebhookChange({ changeId: data.change!.id });
                    void load();
                  } catch (error) {
                    toast.error((error as Error).message);
                  }
                }}
                data-testid="cancel-webhook-change"
              >
                Cancel
              </Button>
            ) : null
          }
        >
          <b>{data.change.summary}</b>{" "}
          {data.change.status === "code_sent" && data.change.sentVia === CONTAINER_SENT_VIA
            ? "· no code needed: a container on this console’s Docker. Applying…"
            : data.change.status === "code_sent"
            ? `· waiting for the code sent to ${data.change.sentVia ?? "your approved channel"}.`
            : "· waiting for your firewall."}
        </StatusLine>
      ) : null}

      {adding ? (
        <RegisterWebhookDialog
          agents={data.agents}
          onClose={() => setAdding(false)}
          onRegistered={(r) => {
            setAdding(false);
            setReveal(r);
            void load();
          }}
        />
      ) : null}

      {reveal ? <WebhookRevealDialog {...reveal} onClose={() => { setReveal(null); void load(); }} /> : null}
    </Sec>
  );
}

function WebhookRow({ hook, canManage, onChanged }: { hook: WebhookView; canManage: boolean; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);

  const toggle = async (enabled: boolean) => {
    setBusy(true);
    try {
      await orpc.webhooks.setWebhookEnabled({ id: hook.id, enabled });
      onChanged();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    setBusy(true);
    try {
      await orpc.webhooks.revokeWebhook({ id: hook.id });
      toast.success(`Removed “${hook.name}”. Deliveries stop within a few seconds.`);
      onChanged();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <ServiceRow
      data-testid={`webhook-${hook.id}`}
      off={!hook.enabled}
      name={
        <>
          {hook.name}
          {hook.checks.map((c) => (
            <Badge key={c} tone="neutral">
              {c === "hmac" ? "Signed" : "Google OIDC"}
            </Badge>
          ))}
          {/* A rebuilt firewall no longer holds the secret. Saying so is the whole point: the
              webhook looks fine from here and every delivery is being turned away. */}
          {hook.readiness === "needs_setup" ? (
            <Badge tone="block" icon={AlertTriangle}>
              Needs its secret again
            </Badge>
          ) : null}
        </>
      }
      desc={
        <>
          Delivers to {hook.targetAgentName ?? "an agent"} on port {hook.targetPort}
          {hook.targetPath !== "/" ? ` at ${hook.targetPath}` : ""}.{" "}
          {hook.deliveredToday === 0 && hook.refusedToday === 0
            ? "Nothing in the last day."
            : `${hook.deliveredToday} delivered, ${hook.refusedToday} refused in the last day.`}
          {hook.lastRefusalReason ? ` Last refusal: ${hook.lastRefusalReason}.` : ""}
          {hook.url ? (
            <span className="mt-1 flex items-center gap-1.5">
              <span className="truncate font-mono text-[12px]">{hook.url}</span>
              <CopyButton value={hook.url} />
            </span>
          ) : null}
        </>
      }
      right={
        canManage ? (
          <>
            <Switch checked={hook.enabled} disabled={busy} onCheckedChange={toggle} aria-label={`Turn ${hook.name} ${hook.enabled ? "off" : "on"}`} />
            <Button variant="ghost" size="sm" disabled={busy} onClick={revoke} aria-label={`Remove ${hook.name}`}>
              <Trash2 className="h-4 w-4" />
            </Button>
          </>
        ) : (
          <Hint>Read-only</Hint>
        )
      }
    />
  );
}
