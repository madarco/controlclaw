ALTER TABLE "vm" ADD COLUMN "last_seen_at" timestamp;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "service_status" text;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "pending_command" jsonb;