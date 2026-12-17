CREATE TABLE "template_apply_grant" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"template_name" text NOT NULL,
	"vm_ids" jsonb NOT NULL,
	"writes" jsonb NOT NULL,
	"applied" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"finished" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"expires_at" timestamp NOT NULL,
	"revoked_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "template_apply_grant" ADD CONSTRAINT "template_apply_grant_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_apply_grant" ADD CONSTRAINT "template_apply_grant_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "template_apply_grant_org_expires_idx" ON "template_apply_grant" USING btree ("organization_id","expires_at");--> statement-breakpoint
CREATE INDEX "template_apply_grant_created_by_idx" ON "template_apply_grant" USING btree ("created_by_user_id");