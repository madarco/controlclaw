import { pgTable, text, timestamp, index } from "drizzle-orm/pg-core";
import { organization, user } from "./auth";

/**
 * A one-time code an owner or admin made to adopt a firewall the console did not create
 * (docs/plans/byoc.md §2). The console needs the plain code to check an HMAC made with it, so it is
 * kept encrypted (`lib/secrets-crypto.ts`) until it is used or expires. Agent codes are made by the
 * firewall and never stored here.
 */
export const adoptionCode = pgTable(
  "adoption_code",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    role: text("role").$type<"mitm">().notNull().default("mitm"),
    codeCiphertext: text("code_ciphertext").notNull(),
    codeIv: text("code_iv").notNull(),
    codeAuthTag: text("code_auth_tag").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    usedAt: timestamp("used_at"),
    usedByVmId: text("used_by_vm_id"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({ pending: index("adoption_code_org_idx").on(t.organizationId, t.expiresAt) }),
);

export type AdoptionCodeRow = typeof adoptionCode.$inferSelect;
