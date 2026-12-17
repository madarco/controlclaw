CREATE TABLE "agent_activity" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text,
	"source" text NOT NULL,
	"status" text NOT NULL,
	"occurred_at" timestamp NOT NULL,
	"summary" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dedupe_key" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_activity" ADD CONSTRAINT "agent_activity_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_activity_org_occurred_idx" ON "agent_activity" USING btree ("organization_id","occurred_at");--> statement-breakpoint
CREATE INDEX "agent_activity_org_source_occurred_idx" ON "agent_activity" USING btree ("organization_id","source","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_activity_org_dedupe_key" ON "agent_activity" USING btree ("organization_id","dedupe_key");