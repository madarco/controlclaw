CREATE TABLE "ai_quota_sample" (
	"organization_id" text NOT NULL,
	"hour" timestamp NOT NULL,
	"used_usd" double precision NOT NULL,
	"available_usd" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_topup_purchase" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"stripe_session_id" text NOT NULL,
	"credit_usd" integer NOT NULL,
	"amount_cents" bigint NOT NULL,
	"currency" text DEFAULT 'usd' NOT NULL,
	"requested_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ai_topup_purchase_stripe_session_id_unique" UNIQUE("stripe_session_id")
);
--> statement-breakpoint
CREATE TABLE "llm_run_usage" (
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"run_id" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"activity" text DEFAULT '' NOT NULL,
	"billing" text NOT NULL,
	"credential_provider" text,
	"at" timestamp NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_read_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_write_tokens" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "llm_usage_hourly" (
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"source" text NOT NULL,
	"hour" timestamp NOT NULL,
	"provider" text NOT NULL,
	"api" text DEFAULT '' NOT NULL,
	"model" text NOT NULL,
	"activity" text DEFAULT '' NOT NULL,
	"billing" text NOT NULL,
	"credential_provider" text,
	"calls" integer DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_read_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_write_tokens" bigint DEFAULT 0 NOT NULL,
	"reported_cost_usd" double precision,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "org_ai_quota" ADD COLUMN "topup_usd" double precision DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_quota_sample" ADD CONSTRAINT "ai_quota_sample_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_topup_purchase" ADD CONSTRAINT "ai_topup_purchase_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_run_usage" ADD CONSTRAINT "llm_run_usage_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_usage_hourly" ADD CONSTRAINT "llm_usage_hourly_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_quota_sample_org_hour" ON "ai_quota_sample" USING btree ("organization_id","hour");--> statement-breakpoint
CREATE INDEX "ai_topup_purchase_org_idx" ON "ai_topup_purchase" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "llm_run_usage_key" ON "llm_run_usage" USING btree ("organization_id","vm_id","run_id","provider","model");--> statement-breakpoint
CREATE INDEX "llm_run_usage_org_vm_at_idx" ON "llm_run_usage" USING btree ("organization_id","vm_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "llm_usage_hourly_key" ON "llm_usage_hourly" USING btree ("organization_id","vm_id","hour","provider","api","model","activity");--> statement-breakpoint
CREATE INDEX "llm_usage_hourly_org_hour_idx" ON "llm_usage_hourly" USING btree ("organization_id","hour");