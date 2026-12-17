ALTER TABLE "vm" ADD COLUMN "mitm_ca_sig" text;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "bootstrap_token_hash" text;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "bootstrap_token_expires_at" timestamp;