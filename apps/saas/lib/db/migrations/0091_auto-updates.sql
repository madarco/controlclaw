CREATE TABLE "org_update_settings" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"auto_update" boolean DEFAULT false NOT NULL,
	"auto_update_confirmed_at" timestamp,
	"window_start_hour" integer DEFAULT 3 NOT NULL,
	"window_hours" integer DEFAULT 3 NOT NULL,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"last_auto_run_at" timestamp,
	"last_auto_batch_id" text
);
--> statement-breakpoint
ALTER TABLE "agent_update_change" ADD COLUMN "purpose" text DEFAULT 'update' NOT NULL;--> statement-breakpoint
ALTER TABLE "org_update_batch" ADD COLUMN "kind" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "org_update_batch" ADD COLUMN "window_ends_at" timestamp;--> statement-breakpoint
ALTER TABLE "org_update_settings" ADD CONSTRAINT "org_update_settings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;