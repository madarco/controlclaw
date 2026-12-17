CREATE TABLE "backup" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text,
	"source_vm_id" text,
	"vm_name" text NOT NULL,
	"kind" text DEFAULT 'agent' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"trigger" text DEFAULT 'manual' NOT NULL,
	"archives" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"plain_bytes" bigint DEFAULT 0 NOT NULL,
	"cipher_bytes" bigint DEFAULT 0 NOT NULL,
	"command_id" text,
	"error" text,
	"expires_at" timestamp,
	"started_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp,
	"requested_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "backup_change" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"vm_id" text,
	"backup_id" text,
	"archive_kind" text,
	"recovery_public_key" text,
	"summary" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"tofu" boolean DEFAULT false NOT NULL,
	"sent_via" text,
	"attempts_left" integer,
	"expires_at" timestamp,
	"command_id" text,
	"error" text,
	"finished_at" timestamp,
	"requested_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "backup_key_wrap" (
	"id" text PRIMARY KEY NOT NULL,
	"backup_id" text NOT NULL,
	"recipient" text NOT NULL,
	"fingerprint" text NOT NULL,
	"wrapped" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "org_backup_settings" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"recovery_public_key" text,
	"recovery_fingerprint" text,
	"recovery_tofu" boolean DEFAULT false NOT NULL,
	"recovery_set_at" timestamp,
	"schedule_hour_utc" integer DEFAULT 3 NOT NULL,
	"schedule_enabled" boolean DEFAULT true NOT NULL,
	"firewall_public_key" text,
	"firewall_fingerprint" text,
	"firewall_key_seen_at" timestamp,
	"last_run_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "backup" ADD CONSTRAINT "backup_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup" ADD CONSTRAINT "backup_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_change" ADD CONSTRAINT "backup_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_change" ADD CONSTRAINT "backup_change_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_change" ADD CONSTRAINT "backup_change_backup_id_backup_id_fk" FOREIGN KEY ("backup_id") REFERENCES "public"."backup"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_key_wrap" ADD CONSTRAINT "backup_key_wrap_backup_id_backup_id_fk" FOREIGN KEY ("backup_id") REFERENCES "public"."backup"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_backup_settings" ADD CONSTRAINT "org_backup_settings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "backup_vm_started_idx" ON "backup" USING btree ("vm_id","started_at");--> statement-breakpoint
CREATE INDEX "backup_org_status_idx" ON "backup" USING btree ("organization_id","status","started_at");--> statement-breakpoint
CREATE INDEX "backup_expires_idx" ON "backup" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "backup_change_org_status_idx" ON "backup_change" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "backup_change_vm_idx" ON "backup_change" USING btree ("vm_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "backup_key_wrap_unique" ON "backup_key_wrap" USING btree ("backup_id","recipient","fingerprint");--> statement-breakpoint
CREATE INDEX "backup_key_wrap_backup_idx" ON "backup_key_wrap" USING btree ("backup_id");--> statement-breakpoint
-- Backfill: rows written before this column existed still have a live `vm_id` unless their agent was
-- already destroyed, and the retention grid groups on `source_vm_id` from now on. Without this they
-- would fall back to the display name, which is the collision the column exists to remove.
UPDATE "backup" SET "source_vm_id" = "vm_id" WHERE "source_vm_id" IS NULL AND "vm_id" IS NOT NULL;
