CREATE TABLE "agent_meetings" (
	"vm_id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"desired" jsonb NOT NULL,
	"applied" jsonb,
	"revision" integer DEFAULT 0 NOT NULL,
	"change_id" text,
	"command_id" text,
	"state" text DEFAULT 'disabled' NOT NULL,
	"sent_via" text,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_meetings" ADD CONSTRAINT "agent_meetings_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_meetings" ADD CONSTRAINT "agent_meetings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_meetings" ADD CONSTRAINT "agent_meetings_command_id_firewall_command_id_fk" FOREIGN KEY ("command_id") REFERENCES "public"."firewall_command"("id") ON DELETE set null ON UPDATE no action;