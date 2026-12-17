-- Idempotent on purpose: the host dry-runs this against production before the merge, so a re-run
-- has to be a no-op rather than an error. Postgres has no IF NOT EXISTS for ADD CONSTRAINT, hence
-- the DO blocks. Same shape as 0056 and 0057.
CREATE TABLE IF NOT EXISTS "webhook_change" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"registration_id" text,
	"kind" text NOT NULL,
	"summary" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"tofu" boolean DEFAULT false NOT NULL,
	"sent_via" text,
	"attempts_left" integer,
	"expires_at" timestamp,
	"error" text,
	"command_id" text,
	"created_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "webhook_registration" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"target_vm_id" text,
	"target_port" integer NOT NULL,
	"target_path" text DEFAULT '/' NOT NULL,
	"checks" text[] DEFAULT '{}' NOT NULL,
	"max_body_bytes" integer NOT NULL,
	"per_minute" integer NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"readiness" text DEFAULT 'unknown' NOT NULL,
	"revoked_at" timestamp,
	"created_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "webhook_change" ADD CONSTRAINT "webhook_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "webhook_change" ADD CONSTRAINT "webhook_change_registration_id_webhook_registration_id_fk" FOREIGN KEY ("registration_id") REFERENCES "public"."webhook_registration"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "webhook_registration" ADD CONSTRAINT "webhook_registration_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "webhook_registration" ADD CONSTRAINT "webhook_registration_target_vm_id_vm_id_fk" FOREIGN KEY ("target_vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "webhook_change_org_idx" ON "webhook_change" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "webhook_change_registration_idx" ON "webhook_change" USING btree ("registration_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "webhook_change_one_open_per_org" ON "webhook_change" USING btree ("organization_id") WHERE status in ('queued', 'code_sent');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "webhook_registration_org_idx" ON "webhook_registration" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "webhook_registration_vm_idx" ON "webhook_registration" USING btree ("target_vm_id");