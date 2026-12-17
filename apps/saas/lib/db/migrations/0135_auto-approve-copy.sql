CREATE TABLE "auto_approve_copy" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"version" bigint DEFAULT 0 NOT NULL,
	"seeded_at" timestamp,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "permission_request" ADD COLUMN "resolved_by" text;--> statement-breakpoint
ALTER TABLE "auto_approve_copy" ADD CONSTRAINT "auto_approve_copy_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;