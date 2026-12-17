-- Idempotent on purpose: the host dry-runs this against production before the merge, so a re-run has
-- to be a no-op rather than an error. Same shape as 0056–0058. Postgres has no IF NOT EXISTS for
-- CREATE TYPE, hence the DO block; ADD COLUMN does have one.
DO $$ BEGIN
	CREATE TYPE "public"."vm_disk_state" AS ENUM('none', 'locked', 'unlocked');
EXCEPTION
	WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN IF NOT EXISTS "disk_state" "vm_disk_state" DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN IF NOT EXISTS "disk_tang_thumbprint" text;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN IF NOT EXISTS "disk_recovery_blob" jsonb;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN IF NOT EXISTS "disk_unlock_identity" text;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN IF NOT EXISTS "disk_unlock_fingerprint" text;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN IF NOT EXISTS "disk_seen_at" timestamp;
