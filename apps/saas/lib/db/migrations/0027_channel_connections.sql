ALTER TABLE "agent_channel" DROP CONSTRAINT "agent_channel_vm_id_vm_id_fk";
--> statement-breakpoint
DROP INDEX "agent_channel_vm_type";--> statement-breakpoint
ALTER TABLE "agent_channel" ALTER COLUMN "vm_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_channel_change" ALTER COLUMN "vm_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_channel_change" ADD COLUMN "connection_id" text;--> statement-breakpoint
ALTER TABLE "agent_channel" ADD CONSTRAINT "agent_channel_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_channel_change" ADD CONSTRAINT "agent_channel_change_connection_id_agent_channel_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."agent_channel"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_channel_org_type_idx" ON "agent_channel" USING btree ("organization_id","type");--> statement-breakpoint
CREATE INDEX "agent_channel_change_org_status_idx" ON "agent_channel_change" USING btree ("organization_id","status");--> statement-breakpoint
-- Backfill: every existing per-agent channel becomes a connection assigned to that agent.
-- The firewall keys its store by the connection id and has none for rows written before this,
-- so both sides mint the same key from what they do have (`legacy:<vm_id>:<type>`); the firewall
-- does it when it converts its v1 store (rust/bins/mitm-agent/src/channels/chan/store.rs).
UPDATE "agent_channel" SET "id" = 'legacy:' || "vm_id" || ':' || "type"::text WHERE "vm_id" IS NOT NULL AND "id" NOT LIKE 'legacy:%';--> statement-breakpoint
UPDATE "agent_channel_change" AS c SET "connection_id" = a."id" FROM "agent_channel" AS a WHERE a."vm_id" = c."vm_id" AND a."type" = c."channel_type" AND c."connection_id" IS NULL;
