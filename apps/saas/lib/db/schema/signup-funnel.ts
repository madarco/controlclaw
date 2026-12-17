import { sql } from "drizzle-orm";
import { boolean, index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { organization, user } from "./auth";

/**
 * One person's way through sign-up and onboarding (`apps/saas/docs/features/signup-funnel.md`).
 *
 * The id is the `cc_journey` cookie the first sign-up page sets, so the steps before the account
 * exists can be tied to the account made afterwards. A journey with no cookie (a Google sign-up from
 * `/login`, the backfill) gets an id of its own. `user_id` and `organization_id` are filled in once
 * they exist; deleting the user or the organization keeps the steps, without the link.
 *
 * `furthest_step` is the furthest step of the main line reached (`SIGNUP_STEPS` ranks), kept here so
 * the People list is one query. No raw IP: `ip_hash` is the same HMAC as `signup_request.ip_hash`.
 */
export const signupJourney = pgTable(
  "signup_journey",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "set null" }),
    ipHash: text("ip_hash"),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    furthestStep: text("furthest_step").notNull(),
    /** The latest step of any kind (a check, a page, a payment), and when. */
    lastStep: text("last_step").notNull(),
    furthestAt: timestamp("furthest_at").defaultNow().notNull(),
    lastEventAt: timestamp("last_event_at").defaultNow().notNull(),
    /** Made by the backfill from what the database already knew, not seen as it happened. */
    inferred: boolean("inferred").default(false).notNull(),
  },
  (t) => [
    index("signup_journey_started_idx").on(t.startedAt),
    index("signup_journey_user_idx").on(t.userId),
    index("signup_journey_org_idx").on(t.organizationId),
    // New journeys per network, for the page-view route's limit.
    index("signup_journey_ip_started_idx").on(t.ipHash, t.startedAt),
  ],
);

/**
 * One step of a journey: a page seen, a check's verdict, an account made, a payment confirmed.
 * `detail` is small JSON (the bot check's fields, the plan, the template); never a secret, an
 * address or card data. Rows the backfill made have `inferred` set and the time it could tell.
 */
export const signupEvent = pgTable(
  "signup_event",
  {
    id: text("id").primaryKey(),
    journeyId: text("journey_id")
      .notNull()
      .references(() => signupJourney.id, { onDelete: "cascade" }),
    step: text("step").notNull(),
    detail: jsonb("detail").$type<Record<string, unknown>>().default({}).notNull(),
    inferred: boolean("inferred").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    // The timeline of one journey, and its latest step.
    index("signup_event_journey_created_idx").on(t.journeyId, t.createdAt),
    // The funnel's counts for a date range.
    index("signup_event_step_created_idx").on(t.step, t.createdAt),
    // The journey of an emailed sign-up link, looked up by the link's id when it is opened and used.
    index("signup_event_request_idx")
      .on(sql`(${t.detail}->>'requestId')`)
      .where(sql`step = 'email_link_sent'`),
  ],
);

export type SignupJourney = typeof signupJourney.$inferSelect;
export type SignupEvent = typeof signupEvent.$inferSelect;
