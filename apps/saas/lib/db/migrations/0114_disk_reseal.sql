ALTER TABLE "org_backup_settings" ADD COLUMN "recovery_key_history" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "org_backup_settings" ADD COLUMN "disk_reseal" jsonb;