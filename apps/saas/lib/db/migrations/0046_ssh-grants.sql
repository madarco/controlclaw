CREATE TABLE "ssh_grant" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"summary" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"note" text,
	"window_hours" integer NOT NULL,
	"sent_via" text,
	"attempts_left" integer,
	"code_expires_at" timestamp,
	"command_id" text,
	"error" text,
	"requested_by_user_id" text,
	"ssh_user" text,
	"host" text,
	"sudo" boolean DEFAULT false NOT NULL,
	"fingerprint" text,
	"opened_at" timestamp,
	"ends_at" timestamp,
	"closed_at" timestamp,
	"private_key" text,
	"private_key_deleted_at" timestamp,
	"read_count" integer DEFAULT 0 NOT NULL,
	"last_read_at" timestamp,
	"last_read_by_user_id" text,
	"hetzner_firewall_id" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ssh_grant" ADD CONSTRAINT "ssh_grant_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ssh_grant" ADD CONSTRAINT "ssh_grant_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ssh_grant_vm_status_idx" ON "ssh_grant" USING btree ("vm_id","status");--> statement-breakpoint
CREATE INDEX "ssh_grant_org_status_idx" ON "ssh_grant" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "ssh_grant_status_ends_idx" ON "ssh_grant" USING btree ("status","ends_at");