ALTER TABLE "vm" ADD COLUMN "provision_token_hash" text;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "provision_token_expires_at" timestamp;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "provision" jsonb;