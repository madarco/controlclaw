import { authedProcedure } from "@/lib/orpc";
import { db } from "@/lib/db";
import { event } from "@/lib/db/schema/events";
import { and, eq, desc } from "drizzle-orm";
import { customerVisibleEvents } from "@/lib/events";
import { listRecentEventsInputSchema } from "./events.schema";

const listRecentEvents = authedProcedure
  .input(listRecentEventsInputSchema)
  .handler(async ({ input, context }) => {
    const rows = await db
      .select({
        id: event.id,
        type: event.type,
        payload: event.payload,
        createdAt: event.createdAt,
      })
      .from(event)
      // Operator actions carry this organization's id so an operator knows whose box it was; they
      // are not this organization's to read.
      .where(and(eq(event.organizationId, context.session.organizationId), customerVisibleEvents(event.type)))
      .orderBy(desc(event.createdAt))
      .limit(input.limit);

    return rows;
  });

export const eventsRouter = {
  listRecentEvents,
};
