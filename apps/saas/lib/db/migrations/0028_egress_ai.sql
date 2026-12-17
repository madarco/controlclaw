ALTER TYPE "public"."llm_provider" ADD VALUE 'vercel_gateway';--> statement-breakpoint
CREATE TABLE "egress_ai_settings" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"credential_id" text,
	"model" text NOT NULL,
	"daily_call_cap" integer DEFAULT 5000 NOT NULL,
	"scan_interval_hours" integer DEFAULT 6 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "egress_ai_settings" ADD CONSTRAINT "egress_ai_settings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "egress_ai_settings" ADD CONSTRAINT "egress_ai_settings_credential_id_llm_credential_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."llm_credential"("id") ON DELETE set null ON UPDATE no action;