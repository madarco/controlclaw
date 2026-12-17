CREATE TABLE "skill_import_preview" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"created_by_user_id" text,
	"hash" text,
	"files" jsonb,
	"source" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "org_skill_version" ADD COLUMN "source" jsonb;--> statement-breakpoint
ALTER TABLE "skill_import_preview" ADD CONSTRAINT "skill_import_preview_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_import_preview" ADD CONSTRAINT "skill_import_preview_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "skill_import_preview_org_idx" ON "skill_import_preview" USING btree ("organization_id","created_at");