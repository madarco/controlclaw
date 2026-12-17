ALTER TABLE "vm" ADD COLUMN "transport_name" text;
--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "handle_certificate_ready_at" timestamp;
--> statement-breakpoint
ALTER TABLE "ready_pool_box" ADD COLUMN "neutral_name" text;
--> statement-breakpoint
ALTER TABLE "ready_pool_box" ADD COLUMN "domain_suffix" text;
--> statement-breakpoint
ALTER TABLE "ready_pool_box" ADD COLUMN "public_facts" jsonb;
