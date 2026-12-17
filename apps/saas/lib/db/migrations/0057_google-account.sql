-- Idempotent on purpose: the host dry-runs this against production before the merge, so a re-run
-- has to be a no-op rather than an error. Postgres has no IF NOT EXISTS for ADD CONSTRAINT, hence
-- the DO blocks. Same shape as 0056.
CREATE TABLE IF NOT EXISTS "google_account" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"account_label" text,
	"services" text[] DEFAULT '{}' NOT NULL,
	"scopes" text[] DEFAULT '{}' NOT NULL,
	"gmail_scope" text DEFAULT 'read-send' NOT NULL,
	"drive_scope" text DEFAULT 'readonly' NOT NULL,
	"audience" text DEFAULT 'external_testing' NOT NULL,
	"client_id" text,
	"project_id" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "google_agent_state" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"gog_version" text,
	"has_placeholder" boolean DEFAULT false NOT NULL,
	"last_error" text,
	"reported_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "google_assignment" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"account_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "google_change" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"account_id" text,
	"vm_id" text,
	"kind" text NOT NULL,
	"services" text[],
	"gmail_scope" text,
	"drive_scope" text,
	"audience" text,
	"client_id" text,
	"project_id" text,
	"authorize_url" text,
	"oauth_state" text,
	"summary" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"tofu" boolean DEFAULT false NOT NULL,
	"sent_via" text,
	"attempts_left" integer,
	"expires_at" timestamp,
	"error" text,
	"command_id" text,
	"requested_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN IF NOT EXISTS "google_seen_at" timestamp;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "google_account" ADD CONSTRAINT "google_account_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "google_agent_state" ADD CONSTRAINT "google_agent_state_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "google_agent_state" ADD CONSTRAINT "google_agent_state_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "google_assignment" ADD CONSTRAINT "google_assignment_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "google_assignment" ADD CONSTRAINT "google_assignment_account_id_google_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."google_account"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "google_assignment" ADD CONSTRAINT "google_assignment_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "google_change" ADD CONSTRAINT "google_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "google_change" ADD CONSTRAINT "google_change_account_id_google_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."google_account"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "google_change" ADD CONSTRAINT "google_change_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "google_account_org" ON "google_account" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "google_agent_state_vm" ON "google_agent_state" USING btree ("vm_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "google_agent_state_org_idx" ON "google_agent_state" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "google_assignment_account_vm" ON "google_assignment" USING btree ("account_id","vm_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "google_assignment_org_idx" ON "google_assignment" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "google_assignment_vm_idx" ON "google_assignment" USING btree ("vm_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "google_change_org_idx" ON "google_change" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "google_change_oauth_state" ON "google_change" USING btree ("oauth_state");