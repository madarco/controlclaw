CREATE TYPE "public"."agent_channel_type" AS ENUM('telegram', 'slack', 'whatsapp');--> statement-breakpoint
CREATE TABLE "firewall_command" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"mitm_vm_id" text NOT NULL,
	"action" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"payload_ciphertext" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"result" jsonb,
	"requested_by_user_id" text,
	"sent_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_channel" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"type" "agent_channel_type" NOT NULL,
	"label" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"secret_hint" text,
	"mode" text DEFAULT 'plain' NOT NULL,
	"box_status" jsonb,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_channel_change" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"channel_type" "agent_channel_type" NOT NULL,
	"kind" text NOT NULL,
	"summary" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"tofu" boolean DEFAULT false NOT NULL,
	"sent_via" text,
	"attempts_left" integer,
	"expires_at" timestamp,
	"command_id" text,
	"error" text,
	"requested_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "firewall_command" ADD CONSTRAINT "firewall_command_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "firewall_command" ADD CONSTRAINT "firewall_command_mitm_vm_id_vm_id_fk" FOREIGN KEY ("mitm_vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_channel" ADD CONSTRAINT "agent_channel_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_channel" ADD CONSTRAINT "agent_channel_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_channel_change" ADD CONSTRAINT "agent_channel_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_channel_change" ADD CONSTRAINT "agent_channel_change_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "firewall_command_box_status_idx" ON "firewall_command" USING btree ("mitm_vm_id","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_channel_vm_type" ON "agent_channel" USING btree ("vm_id","type");--> statement-breakpoint
CREATE INDEX "agent_channel_org_idx" ON "agent_channel" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "agent_channel_change_vm_status_idx" ON "agent_channel_change" USING btree ("vm_id","status");--> statement-breakpoint
ALTER TABLE "vm" DROP COLUMN "pending_command";