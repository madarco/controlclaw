import { pgTable, text, timestamp, boolean, integer, index, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { vm } from "./vm";

/**
 * An agent box joining the owner's own Tailscale network
 * (`apps/saas/docs/features/tailscale.md`).
 *
 * The auth key the owner pastes is never stored here. It rides the encrypted half of one firewall
 * command (`firewall_command.payload_ciphertext`, wiped the moment the firewall picks the command
 * up), the firewall hands it to the box, and `tailscale up` consumes it. Nothing in this schema
 * can hold it, which is the point: ControlClaw is not in the path of the shell the owner gets.
 *
 * What is kept is what the console shows — which agent is on the tailnet, under which name and
 * address, whether Tailscale SSH is on, and the history of the join/leave round trips.
 */

/** `off` = never joined or left again; `pending` = handed to the firewall; the rest are the box's word. */
export type AgentTailscaleState = "off" | "pending" | "joined" | "failed";

export const agentTailscale = pgTable(
  "agent_tailscale",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    state: text("state").$type<AgentTailscaleState>().notNull().default("off"),
    /**
     * Whether Tailscale SSH is on. What the join asked for, confirmed by the box: a live status
     * read can RAISE it (the node has started advertising its host keys) but never lower it,
     * because a node that has just come up with `--ssh` does not advertise them for a moment.
     * Leaving and joining again is the only way to change it.
     */
    ssh: boolean("ssh").notNull().default(false),
    /**
     * Tailscale Serve answers for the box's pages at its tailnet name (Remote access on a
     * self-hosted console, docs/features/tailscale.md). The box's word, from its join result.
     */
    serve: boolean("serve").notNull().default(false),
    /**
     * Remote access made this join (a key the console minted), so turning Remote access off takes the
     * box off again. A join with a key the owner pasted is theirs and stays. Set when the join starts.
     */
    viaRemoteAccess: boolean("via_remote_access").notNull().default(false),
    /** The MagicDNS name the box reported, e.g. `marco-bot.tail1234.ts.net`. */
    tailnetName: text("tailnet_name"),
    /** The box's address on the tailnet (100.x.y.z). */
    tailnetIp: text("tailnet_ip"),
    /** When the box last said any of the three above. */
    reportedAt: timestamp("reported_at"),
    joinedAt: timestamp("joined_at"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [uniqueIndex("agent_tailscale_vm").on(t.vmId), index("agent_tailscale_org_idx").on(t.organizationId)],
);

export type TailscaleChangeKind = "join" | "leave";
/** `queued` = waiting for the firewall; `awaiting_code` = it sent a code; the rest are final. */
export type TailscaleChangeStatus = "queued" | "awaiting_code" | "applied" | "failed" | "expired" | "cancelled";

export const tailscaleChange = pgTable(
  "tailscale_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Always about one box. */
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    kind: text("kind").$type<TailscaleChangeKind>().notNull(),
    /** The firewall's own one-line summary (also what the code message says). */
    summary: text("summary").notNull(),
    status: text("status").$type<TailscaleChangeStatus>().notNull().default("queued"),
    /** True when the firewall applied it without a code (nobody is approved on any channel yet). */
    tofu: boolean("tofu").notNull().default(false),
    /** Where the code went, e.g. "telegram:Marco". */
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    expiresAt: timestamp("expires_at"),
    commandId: text("command_id"),
    error: text("error"),
    requestedByUserId: text("requested_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("tailscale_change_vm_status_idx").on(t.vmId, t.status), index("tailscale_change_org_status_idx").on(t.organizationId, t.status)],
);
