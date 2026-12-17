"use client";

import { useCallback, useState } from "react";
import { Settings, ShieldCheck, Webhook } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import type { ChannelKey, InboundChannelListItem } from "../lib/inbound.schema";

interface InboundChannelsListProps {
  initial: InboundChannelListItem[];
  canManage: boolean;
}

export function InboundChannelsList({ initial, canManage }: InboundChannelsListProps) {
  const [items, setItems] = useState(initial);

  const applyLocal = useCallback((key: ChannelKey, patch: Partial<InboundChannelListItem>) => {
    setItems((prev) => prev.map((c) => (c.key === key ? { ...c, ...patch } : c)));
  }, []);

  const handleToggle = useCallback(
    async (channel: InboundChannelListItem) => {
      if (!canManage) return;
      const next = !channel.enabled;
      applyLocal(channel.key, { enabled: next });
      try {
        const updated = await orpc.inbound.setInboundChannelEnabled({
          key: channel.key,
          enabled: next,
        });
        applyLocal(channel.key, updated);
      } catch (err) {
        console.error("setInboundChannelEnabled failed", err);
        applyLocal(channel.key, { enabled: channel.enabled });
        toast.error("Couldn’t update the channel. Try again.");
      }
    },
    [applyLocal, canManage],
  );

  return (
    <>
      <PageHead
        title="Inbound channels"
        sub="Where your agents receive messages. Turn a channel on and its messages pass through the firewall before they reach OpenClaw. No webhooks to set up."
        actions={
          <Button
            variant="outline-surface"
            onClick={() => toast.info("Custom webhooks: coming soon")}
          >
            <Webhook className="h-[14px] w-[14px]" />
            Custom webhook
          </Button>
        }
      />

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
        {items.map((channel) => (
          <ChannelTile
            key={channel.key}
            channel={channel}
            canManage={canManage}
            onToggle={() => handleToggle(channel)}
          />
        ))}
      </div>

      <div className="mt-[18px] flex gap-3 rounded-[12px] border border-line bg-bg-2 px-4 py-3 text-[13px] text-ink-2">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-ink-2" />
        <div>
          The firewall scans every inbound message, public or private, for prompt injection and abuse
          before your agent sees it. You can hold messages from untrusted sources for approval in{" "}
          <strong className="text-ink">Security rules</strong>.
        </div>
      </div>
    </>
  );
}

interface ChannelTileProps {
  channel: InboundChannelListItem;
  canManage: boolean;
  onToggle: () => void;
}

function ChannelTile({ channel, canManage, onToggle }: ChannelTileProps) {
  return (
    <div
      className={cn(
        "flex flex-col rounded-[14px] border border-line bg-surface p-[18px] transition-colors",
        !channel.enabled && "opacity-90",
      )}
    >
      <div className="flex items-start gap-3">
        <div
          className="grid h-10 w-10 shrink-0 place-items-center rounded-[10px] text-[16px] font-semibold text-white"
          style={{ background: channel.color }}
          aria-hidden="true"
        >
          {channel.letter}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[14.5px] font-semibold text-ink">{channel.name}</div>
          <div className="truncate text-[12.5px] text-ink-2">{channel.sub}</div>
        </div>
        <Switch
          checked={channel.enabled}
          onCheckedChange={onToggle}
          disabled={!canManage}
          aria-label={`Turn ${channel.name} on or off`}
        />
      </div>

      <p className="mt-3 text-[13px] text-ink-2">{channel.desc}</p>

      <div className="mt-4 flex items-center gap-2">
        <span
          className={cn(
            "inline-flex h-[22px] items-center gap-1.5 rounded-full px-2 text-[11.5px] font-semibold",
            channel.enabled ? "bg-allow-soft text-allow-fg" : "bg-bg-2 text-ink-2",
          )}
        >
          <span
            className={cn(
              "h-[6px] w-[6px] rounded-full",
              channel.enabled ? "bg-allow" : "bg-ink-2",
            )}
          />
          {channel.enabled ? "Connected" : "Off"}
        </span>
        <div className="flex-1" />
        <Button
          variant="outline-surface"
          size="sm"
          disabled={!channel.enabled}
          onClick={() => toast.info(`Configure ${channel.name}: coming soon`)}
        >
          <Settings className="h-[13px] w-[13px]" />
          Configure
        </Button>
      </div>
    </div>
  );
}
