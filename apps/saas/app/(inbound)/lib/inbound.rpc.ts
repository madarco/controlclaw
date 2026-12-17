import { ORPCError } from "@orpc/server";
import { eq } from "drizzle-orm";
import { authedProcedure } from "@/lib/orpc";
import { cuid, db } from "@/lib/db";
import { inboundChannelSetting } from "@/lib/db/schema/inbound";
import { emit } from "@/lib/events";
import { hasPermission } from "@/lib/permissions";
import {
  BUILTIN_CHANNELS,
  type InboundChannelListItem,
  setInboundChannelEnabledInputSchema,
} from "./inbound.schema";

type Row = typeof inboundChannelSetting.$inferSelect;

function merge(channel: (typeof BUILTIN_CHANNELS)[number], row: Row | undefined): InboundChannelListItem {
  return {
    key: channel.key,
    name: channel.name,
    letter: channel.letter,
    color: channel.color,
    desc: channel.defaultDesc,
    sub: row?.sub ?? channel.defaultSub,
    enabled: row?.enabled ?? false,
    updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

export async function runListInboundChannels(organizationId: string): Promise<InboundChannelListItem[]> {
  const rows = await db
    .select()
    .from(inboundChannelSetting)
    .where(eq(inboundChannelSetting.organizationId, organizationId));

  return BUILTIN_CHANNELS.map((channel) =>
    merge(channel, rows.find((r) => r.channelKey === channel.key)),
  );
}

const listInboundChannels = authedProcedure.handler(
  async ({ context }): Promise<InboundChannelListItem[]> => {
    return runListInboundChannels(context.session.organizationId);
  },
);

const setInboundChannelEnabled = authedProcedure
  .input(setInboundChannelEnabledInputSchema)
  .handler(async ({ input, context }): Promise<InboundChannelListItem> => {
    if (!hasPermission(context.session.memberRole, "manageInboundChannels")) {
      throw new ORPCError("FORBIDDEN", { message: "You don’t have permission to change channels." });
    }

    const organizationId = context.session.organizationId;
    const channel = BUILTIN_CHANNELS.find((c) => c.key === input.key);
    if (!channel) {
      throw new ORPCError("NOT_FOUND", { message: "Unknown channel" });
    }

    const [row] = await db
      .insert(inboundChannelSetting)
      .values({
        id: cuid(),
        organizationId,
        channelKey: input.key,
        enabled: input.enabled,
      })
      .onConflictDoUpdate({
        target: [inboundChannelSetting.organizationId, inboundChannelSetting.channelKey],
        set: { enabled: input.enabled, updatedAt: new Date() },
      })
      .returning();

    await emit({
      type: input.enabled ? "inbound.channel.enabled" : "inbound.channel.disabled",
      organizationId,
      actorUserId: context.session.userId,
      payload: { key: input.key, name: channel.name },
    });

    return merge(channel, row);
  });

export const inboundRouter = {
  listInboundChannels,
  setInboundChannelEnabled,
};
