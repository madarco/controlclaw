ALTER TABLE "org_backup_settings" ADD COLUMN "recovery_signing_public_key" text;--> statement-breakpoint
ALTER TABLE "org_backup_settings" ADD COLUMN "recovery_control_fingerprint" text;--> statement-breakpoint
ALTER TABLE "org_backup_settings" ADD COLUMN "recovery_cert_fingerprint" text;