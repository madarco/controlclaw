import { pgTable, text, timestamp, index } from "drizzle-orm/pg-core";
import { user } from "./auth";

/**
 * A sign-up somebody asked for on another person's behalf, or that a person was sent to finish by
 * email because the sign-up check flagged their browser (`apps/saas/docs/features/sign-up.md`).
 * Nothing is created until a person opens the link and presses Create my account.
 *
 * `id` is the public half: the agent that asked gets a link with it. `secret_hash` is the half that
 * only went to the inbox (sha256 of the secret), which counts as the human check while Turnstile has
 * no keys. Rows are single use (`used_at`), expire after an hour and are kept a day, because the
 * per-IP and per-email limits count them. The IP is stored only as an HMAC.
 */
export const signupRequest = pgTable(
  "signup_request",
  {
    id: text("id").primaryKey(),
    secretHash: text("secret_hash").notNull(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    /** `agent`: an agent or script asked for it. `self`: the person's own sign-up, sent to their inbox. */
    source: text("source").$type<"agent" | "self">().notNull(),
    /** Who asked, as the caller described itself ("Claude"). Untrusted text, shown as such. */
    requestedBy: text("requested_by"),
    ipHash: text("ip_hash"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    usedAt: timestamp("used_at"),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
  },
  (t) => [
    index("signup_request_email_created_idx").on(t.email, t.createdAt),
    index("signup_request_ip_created_idx").on(t.ipHash, t.createdAt),
  ],
);

export type SignupRequest = typeof signupRequest.$inferSelect;
