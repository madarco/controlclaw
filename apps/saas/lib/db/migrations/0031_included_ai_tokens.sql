ALTER TYPE "public"."llm_provider" ADD VALUE 'controlclaw_included';--> statement-breakpoint
CREATE TABLE "org_ai_quota" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"credential_id" text,
	"gateway_key_id" text,
	"limit_usd" double precision DEFAULT 0 NOT NULL,
	"spent_usd" double precision DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"last_error" text,
	"attempted_at" timestamp,
	"synced_at" timestamp,
	"alerted_percent" integer DEFAULT 0 NOT NULL,
	"period_start" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "org_ai_quota" ADD CONSTRAINT "org_ai_quota_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_ai_quota" ADD CONSTRAINT "org_ai_quota_credential_id_llm_credential_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."llm_credential"("id") ON DELETE set null ON UPDATE no action;