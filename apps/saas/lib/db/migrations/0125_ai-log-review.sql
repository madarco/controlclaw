ALTER TABLE "egress_ai_settings" ADD COLUMN "log_review_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "egress_ai_settings" ADD COLUMN "log_review_notify" text DEFAULT 'admins' NOT NULL;--> statement-breakpoint
ALTER TABLE "egress_ai_settings" ADD COLUMN "log_review_notify_user_ids" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "egress_ai_settings" ADD COLUMN "log_review_notify_min_severity" text DEFAULT 'medium' NOT NULL;--> statement-breakpoint
ALTER TABLE "egress_ai_settings" ADD COLUMN "log_review_notified_at" timestamp;--> statement-breakpoint
-- An org that switched "the AI review" off had both halves off: keep it that way.
UPDATE "egress_ai_settings" SET "log_review_enabled" = "enabled";
