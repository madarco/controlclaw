ALTER TABLE "organization_suspension" ADD COLUMN "kind" text DEFAULT 'suspended' NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_suspension" ADD COLUMN "banned_user_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_suspension" ADD COLUMN "blocked_fingerprints" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_suspension" ADD COLUMN "was_suspended" boolean DEFAULT false NOT NULL;