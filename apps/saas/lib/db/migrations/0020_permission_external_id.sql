ALTER TABLE "permission_request" ADD COLUMN "external_id" text;--> statement-breakpoint
-- Requests raised by the org proxy stored the proxy's permission_id in "rule" until now.
UPDATE "permission_request" SET "external_id" = "rule" WHERE "external_id" IS NULL AND "kind" = 'access' AND "vm_id" IS NOT NULL AND "actor_user_id" IS NULL AND "rule" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "permission_request_org_updated_idx" ON "permission_request" USING btree ("organization_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "permission_request_org_external_id" ON "permission_request" USING btree ("organization_id","external_id");