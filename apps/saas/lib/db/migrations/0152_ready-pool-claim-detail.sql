ALTER TABLE "ready_pool_event" ADD COLUMN "detail" text;--> statement-breakpoint
ALTER TABLE "ready_pool_pair" ADD COLUMN "error_detail" text;--> statement-breakpoint
CREATE INDEX "ready_pool_claims" ON "ready_pool_pair" USING btree ("environment","claimed_at");