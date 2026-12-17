CREATE TABLE "ai_finding_review" (
	"activity_id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text,
	"status" text NOT NULL,
	"reason" text,
	"confidence" real,
	"summary" text,
	"evidence" jsonb,
	"enrichment" jsonb,
	"email_anyway" boolean DEFAULT false NOT NULL,
	"model" text,
	"steps" integer,
	"input_tokens" integer,
	"output_tokens" integer,
	"ready_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "net_lookup_cache" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"expires_at" timestamp NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_finding_review" ADD CONSTRAINT "ai_finding_review_activity_id_agent_activity_id_fk" FOREIGN KEY ("activity_id") REFERENCES "public"."agent_activity"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_finding_review" ADD CONSTRAINT "ai_finding_review_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_finding_review_org_ready_idx" ON "ai_finding_review" USING btree ("organization_id","ready_at");--> statement-breakpoint
CREATE INDEX "ai_finding_review_status_idx" ON "ai_finding_review" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "net_lookup_cache_expires_idx" ON "net_lookup_cache" USING btree ("expires_at");