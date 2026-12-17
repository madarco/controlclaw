ALTER TABLE "egress_ai_settings" ADD COLUMN "auto_approve_per_hour" integer DEFAULT 30 NOT NULL;--> statement-breakpoint
ALTER TABLE "egress_rule" ADD COLUMN "ai_policy" text;