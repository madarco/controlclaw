CREATE TABLE "secret" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"value_ciphertext" text NOT NULL,
	"value_iv" text NOT NULL,
	"value_auth_tag" text NOT NULL,
	"preview_last4" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "secret" ADD CONSTRAINT "secret_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "secret_org_name_uq" ON "secret" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "secret_organization_id_idx" ON "secret" USING btree ("organization_id");