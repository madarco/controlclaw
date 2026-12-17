ALTER TABLE "ai_finding_turn" ADD COLUMN "asked_by_vm_id" text;--> statement-breakpoint
ALTER TABLE "ai_finding_turn" ADD COLUMN "started_at" timestamp;--> statement-breakpoint
CREATE INDEX "ai_finding_review_reused_from_idx" ON "ai_finding_review" USING btree ("reused_from");