ALTER TABLE "organization" ADD COLUMN "agent_mcp" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "permission_request" ADD COLUMN "proposal" jsonb;--> statement-breakpoint
ALTER TABLE "permission_request" ADD COLUMN "applied_at" timestamp;--> statement-breakpoint
ALTER TABLE "permission_request" ADD COLUMN "apply_error" text;--> statement-breakpoint
ALTER TABLE "permission_request" ADD COLUMN "change_id" text;